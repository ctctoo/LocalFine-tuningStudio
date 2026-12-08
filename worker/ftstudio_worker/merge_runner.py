"""把 LoRA adapter 合并进基座模型，输出可直接加载的完整模型。

用法：
  python merge_runner.py <merge_config.json>

协议：每行 `[FT-MERGE] {json}`，宿主侧解析。日志写 stdout，错误写 stderr。
设计要点：
- 默认在 CPU 上合并：合并阶段不需要 GPU，避免和训练抢显存；
- 先做架构门槛检查（只有 CausalLM 能合并），再加载，避免白跑几 GB；
- 产物必须自检（重新加载 + 一次前向），否则"合并成功"只是文件复制成功；
- 写 manifest（各文件 sha256、参数来源、耗时），便于事后核对。
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import time
import traceback
from typing import Any

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

DTYPES = {"bfloat16": "bfloat16", "float16": "float16", "float32": "float32"}


def mark(stage: str, **fields: Any) -> None:
    payload = {"stage": stage, "ts": round(time.time(), 3), **fields}
    print("[FT-MERGE] " + json.dumps(payload, ensure_ascii=False), flush=True)


def sha256_file(path: str, chunk: int = 8 * 1024 * 1024) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            block = fh.read(chunk)
            if not block:
                break
            h.update(block)
    return h.hexdigest()


def fail(code: str, message: str, detail: str | None = None) -> int:
    mark("failed", code=code, message=message, detail=detail)
    return 1


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: merge_runner.py <config.json>", file=sys.stderr)
        return 2

    with open(argv[0], "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    base_path = cfg.get("base_model")
    adapter_path = cfg.get("adapter")
    out_dir = cfg.get("output_dir")
    dtype_name = str(cfg.get("dtype") or "bfloat16")
    verify = bool(cfg.get("verify", True))
    for name, value in (("base_model", base_path), ("adapter", adapter_path), ("output_dir", out_dir)):
        if not value:
            return fail("FT_E2002", f"配置缺少 {name}")

    started = time.time()
    mark("start", base=base_path, adapter=adapter_path, output=out_dir, dtype=dtype_name)

    try:
        import torch
        from transformers import AutoConfig, AutoModelForCausalLM, AutoTokenizer
        from peft import PeftModel
    except Exception as exc:  # pragma: no cover - 依赖缺失时直接报明原因
        return fail("FT_E1102", "缺少训练依赖（torch / transformers / peft）", str(exc))

    dtype = getattr(torch, DTYPES.get(dtype_name, "bfloat16"))

    # ---- 架构门槛：合并只对 decoder-only 有意义 ----
    try:
        base_cfg = AutoConfig.from_pretrained(base_path, trust_remote_code=False)
    except Exception as exc:
        return fail("FT_E4001", "基座 config.json 无法读取", str(exc))

    archs = list(getattr(base_cfg, "architectures", None) or [])
    arch = archs[0] if archs else ""
    if arch and not (arch.endswith("ForCausalLM") or arch.endswith("LMHeadModel")):
        return fail(
            "FT_E4001",
            f"基座架构 {arch} 不是 CausalLM，无法用当前引擎合并",
            "请选择纯文本 CausalLM 基座（如 Qwen2.5-0.5B-Instruct）",
        )
    mark("checked", architecture=arch or None)

    # ---- 加载 ----
    t0 = time.time()
    try:
        tokenizer_src = adapter_path if os.path.exists(os.path.join(adapter_path, "tokenizer.json")) else base_path
        tokenizer = AutoTokenizer.from_pretrained(tokenizer_src, trust_remote_code=False)
        model = AutoModelForCausalLM.from_pretrained(
            base_path,
            torch_dtype=dtype,
            low_cpu_mem_usage=True,
            device_map="cpu",
            trust_remote_code=False,
        )
    except Exception as exc:
        return fail("FT_E2003", "基座模型加载失败（显存/内存不足或文件不完整）", str(exc))
    params = sum(p.numel() for p in model.parameters())
    mark("base_loaded", seconds=round(time.time() - t0, 1), params=params)

    # ---- 合并 ----
    t0 = time.time()
    try:
        peft_model = PeftModel.from_pretrained(model, adapter_path, is_trainable=False)
        trainable = sum(p.numel() for p in peft_model.parameters() if p.requires_grad)
        mark("adapter_loaded", adapter_params=trainable)
        merged = peft_model.merge_and_unload()
    except Exception as exc:
        return fail("FT_E2003", "adapter 合并失败（adapter 与基座不匹配？）", str(exc))
    mark("merged", seconds=round(time.time() - t0, 1), params=sum(p.numel() for p in merged.parameters()))

    # ---- 保存 ----
    t0 = time.time()
    try:
        os.makedirs(out_dir, exist_ok=True)
        merged.save_pretrained(out_dir, safe_serialization=True, max_shard_size="5GB")
        tokenizer.save_pretrained(out_dir)
    except Exception as exc:
        return fail("FT_E2004", "保存合并模型失败（磁盘空间不足？）", str(exc))
    mark("saved", seconds=round(time.time() - t0, 1))

    # ---- 自检：重新加载并做一次前向，确认产物真的可用 ----
    verified = False
    verify_error: str | None = None
    if verify:
        t0 = time.time()
        try:
            reloaded = AutoModelForCausalLM.from_pretrained(
                out_dir, torch_dtype=dtype, low_cpu_mem_usage=True, device_map="cpu"
            )
            reloaded.eval()
            tok2 = AutoTokenizer.from_pretrained(out_dir, trust_remote_code=False)
            batch = tok2("merge check", return_tensors="pt")
            with torch.no_grad():
                out = reloaded(**batch)
            if out.logits.shape[0] != 1:
                raise RuntimeError("前向输出形状异常")
            verified = True
            mark("verified", seconds=round(time.time() - t0, 1), logits_shape=list(out.logits.shape))
        except Exception as exc:
            verify_error = str(exc)
            mark("verify_failed", detail=verify_error)

    # ---- manifest ----
    try:
        files = []
        for name in sorted(os.listdir(out_dir)):
            full = os.path.join(out_dir, name)
            if not os.path.isfile(full):
                continue
            files.append({"name": name, "sizeBytes": os.path.getsize(full), "sha256": sha256_file(full)})
        manifest = {
            "baseModel": base_path,
            "adapter": adapter_path,
            "architecture": arch or None,
            "dtype": dtype_name,
            "paramsCount": params,
            "verified": verified,
            "verifyError": verify_error,
            "elapsedSeconds": round(time.time() - started, 1),
            "files": files,
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "note": "LoRA adapter 已合并进基座；此目录可直接作为模型目录加载",
        }
        with open(os.path.join(out_dir, "merge_manifest.json"), "w", encoding="utf-8") as fh:
            json.dump(manifest, fh, ensure_ascii=False, indent=2)
    except Exception as exc:
        mark("manifest_failed", detail=str(exc))

    mark("done", seconds=round(time.time() - started, 1), verified=verified, output=out_dir)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except SystemExit:
        raise
    except Exception:  # pragma: no cover
        mark("failed", code="FT_E5001", message="合并进程异常", detail=traceback.format_exc()[-1200:])
        raise SystemExit(1)
