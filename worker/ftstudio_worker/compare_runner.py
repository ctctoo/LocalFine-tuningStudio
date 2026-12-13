"""自定义 Prompt 回答对比：同一 Prompt 分别用基座与 adapter 生成，便于直观比较。

用法：
  python compare_runner.py <config.json>

输出：
  - 每行 `[FT-CMP] {json}` 作为进度与结果事件
  - 完整结果写入 config.result_path

要点：
- 生成模板默认与训练一致（`### Instruction / ### Response`），否则 adapter 的行为会被模板差异污染；
- 温度 0 时用贪心解码，保证同样输入得到同样输出；
- 记录 tokens/s，便于判断是否值得继续调参；
- 离线优先并关闭 kernels：transformers 5.x 首次前向会尝试拉远端内核。
"""
from __future__ import annotations

import json
import os
import sys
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

DTYPES = {"bfloat16": "bfloat16", "float16": "float16", "float32": "float32"}
STOP_SEQUENCES = ["\n### Instruction:", "\n### Response:"]


def mark(stage: str, **fields: Any) -> None:
    print("[FT-CMP] " + json.dumps({"stage": stage, "ts": round(time.time(), 3), **fields}, ensure_ascii=False), flush=True)


def fail(code: str, message: str, detail: str | None = None) -> int:
    mark("failed", code=code, message=message, detail=detail)
    return 1


def render_alpaca(user: str, system: str | None) -> str:
    """与 trainer_peft.render_text 保持一致：本项目训练出的 adapter 用的是这个模板。"""
    head = f"{system}\n\n" if system else ""
    return f"{head}### Instruction:\n{user}\n\n### Response:\n"


def build_prompt(tokenizer, user: str, system: str | None, mode: str) -> tuple[str, str]:
    """返回 (prompt 文本, 实际使用的模板名)。

    外部训练的 adapter（如用 Qwen 官方 chat template）在 alpaca 模板下会退化成复读，
    所以默认 auto：tokenizer 带 chat_template 就用它，否则回落到训练模板。
    """
    if mode in ("auto", "chat") and getattr(tokenizer, "chat_template", None):
        messages = []
        if system:
            messages.append({"role": "system", "content": system})
        messages.append({"role": "user", "content": user})
        try:
            return tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True), "chat"
        except Exception:
            pass
    return render_alpaca(user, system), "alpaca"


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: compare_runner.py <config.json>", file=sys.stderr)
        return 2

    with open(argv[0], "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    base_path = cfg.get("base_model")
    adapter_path = cfg.get("adapter") or None
    prompts = cfg.get("prompts") or []
    result_path = cfg.get("result_path")
    if not base_path or not prompts or not result_path:
        return fail("FT_E2002", "配置缺少 base_model / prompts / result_path")

    dtype_name = str(cfg.get("dtype") or "bfloat16")
    max_new = int(cfg.get("max_new_tokens") or 128)
    temperature = float(cfg.get("temperature") or 0.0)
    template_mode = str(cfg.get("template") or "auto")
    top_p = float(cfg.get("top_p") or 0.95)
    repetition = float(cfg.get("repetition_penalty") or 1.0)

    started = time.time()
    mark("start", base=base_path, adapter=adapter_path, prompts=len(prompts), temperature=temperature)

    try:
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer
    except Exception as exc:
        return fail("FT_E1102", "缺少依赖（torch / transformers）", str(exc))

    dtype = getattr(torch, DTYPES.get(dtype_name, "bfloat16"))
    device = "cuda" if torch.cuda.is_available() else "cpu"

    def load_model(with_adapter: bool):
        from transformers import AutoModelForCausalLM as AM
        model = AM.from_pretrained(
            base_path, torch_dtype=dtype, low_cpu_mem_usage=True, device_map=None, trust_remote_code=False
        )
        # transformers 5.x 会尝试拉远端 kernels，离线环境会长时间阻塞
        try:
            if hasattr(model, "set_use_kernels"):
                model.set_use_kernels(False)
            if hasattr(model.config, "use_kernels"):
                model.config.use_kernels = False
        except Exception:
            pass
        model.to(device)
        if with_adapter and adapter_path:
            from peft import PeftModel
            model = PeftModel.from_pretrained(model, adapter_path, is_trainable=False)
            model = model.to(device)
        model.eval()
        return model

    t0 = time.time()
    try:
        tok_src = adapter_path if adapter_path and os.path.exists(os.path.join(adapter_path, "tokenizer.json")) else base_path
        tokenizer = AutoTokenizer.from_pretrained(tok_src, trust_remote_code=False)
    except Exception as exc:
        return fail("FT_E4001", "tokenizer 加载失败", str(exc))
    mark("tokenizer_loaded", seconds=round(time.time() - t0, 1))

    pad_id = tokenizer.pad_token_id if tokenizer.pad_token_id is not None else 0
    eos_id = tokenizer.eos_token_id

    from transformers import StoppingCriteria, StoppingCriteriaList

    class StopOnStrings(StoppingCriteria):
        def __init__(self, ids: list[list[int]], prompt_len: int) -> None:
            self.ids = ids
            self.prompt_len = prompt_len

        def __call__(self, input_ids, scores, **kwargs) -> bool:  # type: ignore[no-untyped-def]
            if input_ids.shape[1] <= self.prompt_len:
                return False
            tail = input_ids[0, self.prompt_len :].tolist()
            return any(tail[-len(s) :] == s for s in self.ids if len(tail) >= len(s))

    stop_ids = [tokenizer.encode(s, add_special_tokens=False) for s in STOP_SEQUENCES]
    stop_ids = [s for s in stop_ids if s]

    def run_variant(variant: str, model) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for idx, item in enumerate(prompts):
            user = item.get("user") if isinstance(item, dict) else str(item)
            system = item.get("system") if isinstance(item, dict) else None
            text, used_template = build_prompt(tokenizer, user or "", system, template_mode)
            enc = tokenizer(text, return_tensors="pt", truncation=True, max_length=2048)
            prompt_len = int(enc["input_ids"].shape[1])
            enc = {k: v.to(device) for k, v in enc.items()}
            t = time.time()
            try:
                with torch.no_grad():
                    gen = model.generate(
                        **enc,
                        max_new_tokens=max_new,
                        do_sample=temperature > 0,
                        temperature=temperature if temperature > 0 else None,
                        top_p=top_p if temperature > 0 else None,
                        repetition_penalty=repetition,
                        pad_token_id=pad_id,
                        eos_token_id=eos_id,
                        stopping_criteria=StoppingCriteriaList([StopOnStrings(stop_ids, prompt_len)]),
                    )
                new_tokens = int(gen.shape[1]) - prompt_len
                answer = tokenizer.decode(gen[0][prompt_len:], skip_special_tokens=True).strip()
                elapsed = round(time.time() - t, 2)
            except Exception as exc:
                return out + [
                    {
                        "variant": variant,
                        "index": idx,
                        "prompt": user,
                        "answer": "",
                        "error": str(exc),
                        "newTokens": 0,
                        "elapsedSeconds": 0,
                        "tokensPerSecond": 0,
                    }
                ]
            out.append(
                {
                    "variant": variant,
                    "index": idx,
                    "prompt": user,
                    "system": system,
                    "rendered": text,
                    "template": used_template,
                    "answer": answer,
                    "newTokens": new_tokens,
                    "elapsedSeconds": elapsed,
                    "tokensPerSecond": round(new_tokens / elapsed, 1) if elapsed > 0 else 0,
                }
            )
            mark("generated", variant=variant, index=idx, tokens=new_tokens, seconds=elapsed)
        return out

    results: list[dict[str, Any]] = []
    try:
        t0 = time.time()
        base_model = load_model(False)
        mark("base_loaded", seconds=round(time.time() - t0, 1), device=device)
        results += run_variant("base", base_model)
    except Exception as exc:
        return fail("FT_E2003", "基座加载或生成失败（显存不足？）", str(exc))

    if adapter_path:
        try:
            t0 = time.time()
            # 释放基座，改用同一权重 + adapter，避免同时驻留两份
            del base_model
            if device == "cuda":
                torch.cuda.empty_cache()
            tuned = load_model(True)
            mark("adapter_loaded", seconds=round(time.time() - t0, 1))
            results += run_variant("adapter", tuned)
        except Exception as exc:
            mark("adapter_failed", detail=str(exc))
            results.append({"variant": "adapter", "error": str(exc)})

    payload = {
        "baseModel": base_path,
        "adapter": adapter_path,
        "dtype": dtype_name,
        "device": device,
        "options": {
            "maxNewTokens": max_new,
            "temperature": temperature,
            "topP": top_p,
            "repetitionPenalty": repetition,
            "templateMode": template_mode,
        },
        "results": results,
        "elapsedSeconds": round(time.time() - started, 1),
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    try:
        os.makedirs(os.path.dirname(result_path), exist_ok=True)
        with open(result_path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
    except Exception as exc:
        return fail("FT_E2004", "结果写入失败", str(exc))

    mark("done", results=len(results), seconds=payload["elapsedSeconds"])
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except SystemExit:
        raise
    except Exception:  # pragma: no cover
        mark("failed", code="FT_E5001", message="对比进程异常", detail=traceback.format_exc()[-1200:])
        raise SystemExit(1)
