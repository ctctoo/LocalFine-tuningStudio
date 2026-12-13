"""运行模型：加载一次、常驻、多轮对话。

用法：
  python run_runner.py <session_config.json>

与 compare_runner 的区别：那个是一次性批处理，这个活到会话结束。
协议（stdlib-only，便于独立调试）：
  stdin  每行一个 JSON 命令
         {"type":"generate","reqId":"m1","messages":[{role,content}],"system":null,"params":{...}}
         {"type":"stop"}
         {"type":"exit"}
  stdout 每行 `[FT-RUN] {json}` 事件
         {"stage":"loading"|"ready"|"started"|"delta"|"completed"|"too_long"|"failed"|"pong"|"bye"}

设计要点（都是踩过的坑）：
- 生成必须放在子线程：主线程要能继续 readline，否则 stop 指令进不来，用户只能杀进程。
- 协议行走单独的输出流：transformers 的进度条/警告会往 stdout 写，混进来就是解析失败。
- 取消用 StoppingCriteria 而不是杀进程：模型还在显存里，杀进程等于让用户重新等加载。
- 上下文裁剪用 tokenizer 实测长度，不是字符数；超限从最早一轮开始丢并如实上报。
- 离线 + 关 kernels：transformers 5.x 首次前向会尝试拉远端内核，离线环境会卡住。
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import traceback
from typing import Any

os.environ.setdefault("HF_HUB_OFFLINE", "1")
# 关闭 transformers 5.x 的 hub kernels：from_pretrained 默认 use_kernels=True，
# 会在加载过程中解析并拉取预编译 kernel（如 kernels-community/fla）。离线环境下这一步
# 直接抛 ValueError；等加载后再 set_use_kernels(False) 已经来不及。
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("USE_HUB_KERNELS", "0")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

# 库的输出一律走 stderr；协议行独占原始 stdout
_PROTO = sys.stdout
sys.stdout = sys.stderr

_PROTO_LOCK = threading.Lock()
_DTYPES = {"bfloat16": "bfloat16", "float16": "float16", "float32": "float32"}
STOP_SEQUENCES = ["\n### Instruction:", "\n### Response:", "\n<|im_start|>user"]


def mark(stage: str, **fields: Any) -> None:
    payload = {"stage": stage, "ts": round(time.time(), 3), **fields}
    line = "[FT-RUN] " + json.dumps(payload, ensure_ascii=False, default=str) + "\n"
    with _PROTO_LOCK:
        _PROTO.write(line)
        _PROTO.flush()


def fail(code: str, message: str, detail: str | None = None, req_id: str | None = None) -> None:
    mark("failed", code=code, message=message, detail=(detail or "")[-1500:] or None, reqId=req_id)


def render_alpaca(messages: list[dict[str, str]], system: str | None) -> str:
    """训练模板（见 trainer_peft.render_text）。多轮时逐轮拼接，格式与单轮一致。"""
    parts: list[str] = [f"{system}\n\n"] if system else []
    for msg in messages:
        content = (msg.get("content") or "").strip()
        if msg.get("role") == "assistant":
            parts.append(f"{content}\n\n")
        else:
            parts.append(f"### Instruction:\n{content}\n\n### Response:\n")
    return "".join(parts)


def render(
    tokenizer: Any, messages: list[dict[str, str]], system: str | None, mode: str
) -> tuple[str, str]:
    """返回 (prompt, 实际模板名)。auto：有 chat_template 就用它，否则回落到训练模板。"""
    has_chat = bool(getattr(tokenizer, "chat_template", None))
    if mode in ("auto", "chat") and has_chat:
        msgs: list[dict[str, str]] = []
        if system:
            msgs.append({"role": "system", "content": system})
        msgs.extend({"role": m["role"], "content": m["content"]} for m in messages)
        try:
            return tokenizer.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True), "chat"
        except Exception:
            if mode == "chat":
                raise
    return render_alpaca(messages, system), "alpaca"


def count_tokens(tokenizer: Any, text: str) -> int:
    return len(tokenizer(text, add_special_tokens=False)["input_ids"])


def fit_context(
    tokenizer: Any,
    messages: list[dict[str, str]],
    system: str | None,
    mode: str,
    limit: int,
) -> tuple[str, str, list[dict[str, str]], int]:
    """按 tokenizer 实测长度裁剪：超限从最早一轮开始丢，至少保留最后一条 user。"""
    work = list(messages)
    dropped = 0
    while True:
        text, template = render(tokenizer, work, system, mode)
        if count_tokens(tokenizer, text) <= limit or len(work) <= 1:
            return text, template, work, dropped
        work.pop(0)
        dropped += 1


class Session:
    def __init__(self, cfg: dict[str, Any]) -> None:
        self.cfg = cfg
        self.base_path: str = cfg["base_model"]
        self.adapter_path: str | None = cfg.get("adapter") or None
        self.dtype_name = str(cfg.get("dtype") or "bfloat16")
        self.model: Any = None
        self.tokenizer: Any = None
        self.device = "cpu"
        self.ctx_max = 4096
        self.stop_ids: list[list[int]] = []
        self._thread: threading.Thread | None = None
        self._cancel = threading.Event()
        self._busy_req: str | None = None
        self._lock = threading.Lock()

    # ------------------------------- 加载 ------------------------------- #
    def load(self) -> None:
        started = time.time()
        mark("loading", base=self.base_path, adapter=self.adapter_path, dtype=self.dtype_name)

        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer

        # tokenizer 优先取 adapter 自带的（训练时可能改过词表/模板），否则用基座
        tok_src = self.base_path
        if self.adapter_path and os.path.exists(os.path.join(self.adapter_path, "tokenizer_config.json")):
            tok_src = self.adapter_path
        try:
            self.tokenizer = AutoTokenizer.from_pretrained(tok_src, trust_remote_code=False)
        except Exception as exc:
            fail("FT_E4001", "tokenizer 加载失败", str(exc))
            raise

        dtype = getattr(torch, _DTYPES.get(self.dtype_name, "bfloat16"))
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        kwargs: dict[str, Any] = {"low_cpu_mem_usage": True}
        try:
            model = AutoModelForCausalLM.from_pretrained(self.base_path, dtype=dtype, **kwargs)
        except TypeError:
            model = AutoModelForCausalLM.from_pretrained(self.base_path, torch_dtype=dtype, **kwargs)

        # transformers 5.x 前向时会尝试拉远端 kernels，离线环境会长时间阻塞
        for fn in ("set_use_kernels",):
            if hasattr(model, fn):
                try:
                    getattr(model, fn)(False)
                except Exception:
                    pass
        if hasattr(model.config, "use_kernels"):
            try:
                model.config.use_kernels = False
            except Exception:
                pass

        model.to(self.device)
        if self.adapter_path:
            from peft import PeftModel

            model = PeftModel.from_pretrained(model, self.adapter_path, is_trainable=False)
            model = model.to(self.device)
        model.eval()
        self.model = model

        # 位置编码上限决定真实可用上下文，不能只信用户填的值
        pos = getattr(model.config, "max_position_embeddings", None)
        if isinstance(pos, int) and pos > 0:
            self.ctx_max = min(self.ctx_max, pos)
        self.stop_ids = [self.tokenizer.encode(s, add_special_tokens=False) for s in STOP_SEQUENCES]
        self.stop_ids = [s for s in self.stop_ids if s]

        mark(
            "ready",
            device=self.device,
            dtype=self.dtype_name,
            maxContext=self.ctx_max,
            hasChatTemplate=bool(getattr(self.tokenizer, "chat_template", None)),
            vocabSize=getattr(self.tokenizer, "vocab_size", None),
            loadSeconds=round(time.time() - started, 1),
            torchVersion=torch.__version__,
        )

    # ------------------------------- 生成 ------------------------------- #
    def start(self, req_id: str, messages: list[dict[str, str]], system: str | None, params: dict[str, Any]) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                mark("failed", code="FT_E2001", message="上一个回答还在生成中", reqId=req_id)
                return
            self._cancel.clear()
            self._busy_req = req_id
            self._thread = threading.Thread(
                target=self._generate,
                args=(req_id, messages, system, params),
                daemon=True,
                name=f"gen-{req_id}",
            )
            self._thread.start()

    def stop(self) -> None:
        req = self._busy_req
        self._cancel.set()
        mark("stop_requested", reqId=req)

    def busy(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def shutdown(self, timeout: float = 5.0) -> None:
        """退出前先让当前生成收尾，否则已生成的 half answer 会直接丢给宿主。"""
        self._cancel.set()
        th = self._thread
        if th is not None and th.is_alive():
            th.join(timeout)

    def _generate(self, req_id: str, messages: list[dict[str, str]], system: str | None, params: dict[str, Any]) -> None:
        import torch
        from transformers import StoppingCriteria, StoppingCriteriaList, TextIteratorStreamer

        cancel = self._cancel
        try:
            max_new = int(params.get("maxNewTokens") or 256)
            temperature = float(params.get("temperature") or 0.0)
            top_p = float(params.get("topP") or 0.9)
            repetition = float(params.get("repetitionPenalty") or 1.0)
            mode = str(params.get("template") or "auto")
            ctx_limit = int(params.get("maxContext") or self.ctx_max)
            ctx_limit = max(64, min(ctx_limit, self.ctx_max))

            text, template, used_messages, dropped = fit_context(
                self.tokenizer, messages, system, mode, ctx_limit
            )
            prompt_ids = self.tokenizer(text, return_tensors="pt")["input_ids"]
            prompt_len = int(prompt_ids.shape[1])
            budget = ctx_limit - prompt_len
            if budget <= 8:
                mark(
                    "too_long",
                    reqId=req_id,
                    promptTokens=prompt_len,
                    maxContext=ctx_limit,
                    message="输入已占满上下文，无法生成",
                )
                return
            effective_new = min(max_new, budget)
            if dropped:
                mark("context_trimmed", reqId=req_id, dropped=dropped, kept=len(used_messages))

            mark(
                "started",
                reqId=req_id,
                promptTokens=prompt_len,
                maxNewTokens=effective_new,
                template=template,
                # 实际送进模型的文本：模板错配是"回答古怪"的最常见原因，得让用户看得见
                promptPreview=text[:600],
            )

            # timeout 兜底：generate 若异常退出却没 end() streamer，主线程会永久阻塞
            streamer = TextIteratorStreamer(self.tokenizer, skip_prompt=True, skip_special_tokens=True, timeout=600.0)

            class CancelCriteria(StoppingCriteria):
                def __call__(self, input_ids, scores, **kw):  # type: ignore[no-untyped-def]
                    return cancel.is_set()

            gen_kwargs: dict[str, Any] = {
                "max_new_tokens": effective_new,
                "do_sample": temperature > 0,
                "repetition_penalty": repetition,
                "pad_token_id": self.tokenizer.pad_token_id if self.tokenizer.pad_token_id is not None else 0,
                "eos_token_id": self.tokenizer.eos_token_id,
                "streamer": streamer,
                "stopping_criteria": StoppingCriteriaList([CancelCriteria()]),
            }
            if temperature > 0:
                gen_kwargs["temperature"] = temperature
                gen_kwargs["top_p"] = top_p

            input_ids = prompt_ids.to(self.device)
            started = time.time()

            def run_generate() -> None:
                try:
                    with torch.no_grad():
                        self.model.generate(inputs=input_ids, attention_mask=torch.ones_like(input_ids), **gen_kwargs)
                except Exception as exc:  # 让主线程通过 streamer 结束后统一处理
                    mark("generate_error", reqId=req_id, detail=str(exc)[-1200:])
                    try:
                        streamer.end()
                    except Exception:
                        pass

            worker = threading.Thread(target=run_generate, daemon=True, name=f"genrun-{req_id}")
            worker.start()

            chunks: list[str] = []
            for piece in streamer:
                chunks.append(piece)
                mark("delta", reqId=req_id, text=piece)
            worker.join()

            answer = "".join(chunks)
            elapsed = round(time.time() - started, 2)
            stopped = cancel.is_set()
            # 用 tokenizer 复算 token 数，避免 streamer 分片数与 token 数不一致
            new_tokens = count_tokens(self.tokenizer, answer) if answer else 0
            mark(
                "completed",
                reqId=req_id,
                text=answer,
                newTokens=new_tokens,
                promptTokens=prompt_len,
                elapsedSeconds=elapsed,
                tokensPerSecond=round(new_tokens / elapsed, 1) if elapsed > 0 and new_tokens else 0,
                stopped=stopped,
                template=template,
                dropped=dropped,
            )
        except Exception as exc:
            fail("FT_E2003", "生成失败", f"{exc}\n{traceback.format_exc()}", req_id)
        finally:
            self._busy_req = None


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: run_runner.py <session.json>", file=sys.stderr)
        return 2
    with open(argv[0], "r", encoding="utf-8") as fh:
        cfg = json.load(fh)
    if not cfg.get("base_model"):
        fail("FT_E2002", "配置缺少 base_model")
        return 1

    session = Session(cfg)
    try:
        session.load()
    except Exception:
        return 1

    while True:
        line = sys.stdin.readline()
        if not line:
            break  # 宿主关闭了 stdin
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except Exception:
            mark("bad_command", raw=line[:200])
            continue
        kind = cmd.get("type")
        if kind == "generate":
            req_id = str(cmd.get("reqId") or "")
            messages = cmd.get("messages") or []
            if not req_id or not messages:
                mark("failed", code="FT_E2002", message="generate 缺少 reqId / messages", reqId=req_id or None)
                continue
            session.start(req_id, messages, cmd.get("system"), cmd.get("params") or {})
        elif kind == "stop":
            session.stop()
        elif kind == "ping":
            mark("pong", busy=session.busy())
        elif kind == "exit":
            session.shutdown()
            break
        else:
            mark("bad_command", raw=line[:200])

    session.shutdown()
    mark("bye")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except SystemExit:
        raise
    except Exception:
        fail("FT_E5001", "运行进程异常", traceback.format_exc()[-1200:])
        raise SystemExit(1)
