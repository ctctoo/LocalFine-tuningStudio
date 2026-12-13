"""测试集批量评估：对比基座与 LoRA Adapter 的真实 loss 与生成。

用法（在 WSL 内执行）：
  python batch_eval.py <model> <adapter|none> <eval.jsonl> [--max-len 128] [--gen 2]

指标：
- full_loss：整段序列平均 CE loss（与训练目标一致）
- response_loss：只算 `### Response:` 之后的 token，prompt 用 -100 屏蔽
- perplexity：exp(response_loss)，仅作参考（tiny 模型数值会很大）
- 生成：给定 prompt 用相同模板续写，展示基座 / adapter 的实际差异

所有 loss 都是 teacher-forcing 前向的真实计算，不用字符串相似度冒充。
"""
from __future__ import annotations

import json
import math
import os
import sys
import time
from typing import Any

os.environ.setdefault("HF_HUB_OFFLINE", "1")
# 关闭 transformers 5.x 的 hub kernels：from_pretrained 默认 use_kernels=True，
# 会在加载过程中解析并拉取预编译 kernel（如 kernels-community/fla）。离线环境下这一步
# 直接抛 ValueError；等加载后再 set_use_kernels(False) 已经来不及。
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("USE_HUB_KERNELS", "0")

RESPONSE_MARK = "### Response:\n"


def emit(kind: str, payload: dict[str, Any]) -> None:
    print(f"[{kind}] " + json.dumps(payload, ensure_ascii=False), flush=True)


def load_samples(path: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                try:
                    out.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
    return out


def render(sample: dict[str, Any]) -> tuple[str, str]:
    """返回 (完整文本, prompt 部分)，与 trainer_peft.render_text 完全一致。"""
    if isinstance(sample.get("conversations"), list):
        parts: list[str] = []
        for turn in sample["conversations"]:
            if not isinstance(turn, dict):
                continue
            role = str(turn.get("from") or turn.get("role") or "human")
            value = str(turn.get("value") or turn.get("content") or "")
            label = "Response" if role in ("gpt", "assistant") else "Instruction"
            parts.append(f"### {label}:\n{value}")
        text = "\n\n".join(parts)
        idx = text.rfind(RESPONSE_MARK)
        prompt = text[: idx + len(RESPONSE_MARK)] if idx >= 0 else ""
        return text, prompt
    instruction = str(sample.get("instruction") or sample.get("question") or "")
    extra = str(sample.get("input") or "")
    output = str(sample.get("output") or sample.get("answer") or "")
    user = f"{instruction}\n{extra}".strip() if extra else instruction
    prompt = f"### Instruction:\n{user}\n\n{RESPONSE_MARK}"
    return prompt + output, prompt


def disable_kernels(model: Any) -> None:
    """transformers 5.x 首次前向会拉远端 kernels，离线环境必须关掉。"""
    try:
        if hasattr(model, "set_use_kernels"):
            model.set_use_kernels(False)
        cfg = getattr(model, "config", None)
        if cfg is not None and hasattr(cfg, "use_kernels"):
            cfg.use_kernels = False
    except Exception as exc:
        emit("WARN", {"kernels": str(exc)})


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print("usage: batch_eval.py <model> <adapter|none> <eval.jsonl> [--max-len N] [--gen N]", file=sys.stderr)
        return 2
    model_path, adapter_path, eval_path = argv[0], argv[1], argv[2]
    max_len = 128
    gen_count = 2
    if "--max-len" in argv:
        max_len = int(argv[argv.index("--max-len") + 1])
    if "--gen" in argv:
        gen_count = int(argv[argv.index("--gen") + 1])

    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer
    from peft import PeftModel

    started = time.time()
    tokenizer = AutoTokenizer.from_pretrained(model_path)
    pad_id = tokenizer.pad_token_id if tokenizer.pad_token_id is not None else 0
    load_kwargs = {"torch_dtype": torch.bfloat16, "dtype": torch.bfloat16, "trust_remote_code": False,
                   "low_cpu_mem_usage": True}
    base = AutoModelForCausalLM.from_pretrained(model_path, **load_kwargs)
    disable_kernels(base)
    base.to("cuda" if torch.cuda.is_available() else "cpu").eval()

    model = base
    if adapter_path.lower() != "none":
        model = PeftModel.from_pretrained(base, adapter_path)
        disable_kernels(model)
        model.eval()
    emit("INFO", {"stage": "loaded", "adapter": adapter_path, "cuda": torch.cuda.is_available(),
                  "params_base": sum(p.numel() for p in base.parameters()),
                  "params_trainable": sum(p.numel() for p in model.parameters() if p.requires_grad)})

    samples = load_samples(eval_path)
    full_losses: list[float] = []
    resp_losses: list[float] = []
    per_sample: list[dict[str, Any]] = []

    with torch.no_grad():
        for i, sample in enumerate(samples):
            text, prompt = render(sample)
            enc = tokenizer(text, truncation=True, max_length=max_len, padding=False)
            ids = enc["input_ids"]
            if not ids:
                continue
            plen = 0
            if prompt:
                pids = tokenizer(prompt, truncation=True, max_length=max_len, padding=False)["input_ids"]
                plen = min(len(pids), len(ids) - 1)  # 至少留一个回答 token
            labels = [-100] * plen + ids[plen:]

            inp = torch.tensor([ids], dtype=torch.long, device=model.device)
            lbl = torch.tensor([labels], dtype=torch.long, device=model.device)
            out = model(input_ids=inp, labels=lbl)
            logits = out.logits[0, :-1].float()
            all_target = inp[0, 1:]
            target = lbl[0, 1:]
            import torch.nn.functional as F
            # full_loss：整段序列（不做任何屏蔽）
            fl = float(F.cross_entropy(logits, all_target, reduction="mean").detach())
            # response_loss：只算回答部分（prompt 用 -100 屏蔽）
            valid = target != -100
            if valid.any():
                ce = F.cross_entropy(logits[valid], target[valid], reduction="none")
                rl = float(ce.mean().detach())
            else:
                rl = fl
            full_losses.append(fl)
            resp_losses.append(rl)
            per_sample.append({
                "index": i,
                "instruction": str(sample.get("instruction") or sample.get("question") or "")[:60],
                "prompt_tokens": plen,
                "answer_tokens": len(ids) - plen,
                "full_loss": round(fl, 5),
                "response_loss": round(rl, 5),
            })

    mean_full = sum(full_losses) / max(1, len(full_losses))
    mean_resp = sum(resp_losses) / max(1, len(resp_losses))
    emit("RESULT", {
        "samples": len(full_losses),
        "full_loss": round(mean_full, 5),
        "response_loss": round(mean_resp, 5),
        "response_ppl": round(math.exp(min(20, mean_resp)), 2),
        "elapsed": round(time.time() - started, 1),
        "per_sample": per_sample,
    })

    # 生成对比（用相同 prompt 模板）
    for i, sample in enumerate(samples[:gen_count]):
        text, prompt = render(sample)
        enc = tokenizer(prompt, truncation=True, max_length=max_len, padding=False)
        inp = torch.tensor([enc["input_ids"]], dtype=torch.long, device=model.device)
        try:
            gen = model.generate(
                input_ids=inp,
                max_new_tokens=48,
                do_sample=False,
                pad_token_id=pad_id,
                eos_token_id=tokenizer.eos_token_id if tokenizer.eos_token_id is not None else pad_id,
            )
            decoded = tokenizer.decode(gen[0][len(enc["input_ids"]):], skip_special_tokens=True)
        except Exception as exc:
            decoded = f"<generate failed: {exc}>"
        emit("GEN", {"index": i, "instruction": str(sample.get("instruction") or "")[:60],
                     "generated": decoded[:400]})
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
