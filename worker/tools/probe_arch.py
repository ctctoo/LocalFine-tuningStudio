"""探测 AutoModelForCausalLM 能否加载给定架构：只读 config，不加载权重。

为什么要它：架构名是字符串，靠正则猜"能不能训"一定会错。
- Qwen3.5 的 `Qwen3_5ForConditionalGeneration` 带 text_config，AutoModelForCausalLM 会映射到
  `Qwen3_5ForCausalLM`（纯文本塔），**可以训练**；
- Llava 的 `LlavaForConditionalGeneration` 同样带 text_config，但 AutoModelForCausalLM 里没有
  llava 映射，**不能按 CausalLM 训练**。
两者用静态规则无法区分，只有 transformers 自己的映射表能回答。

用法：python probe_arch.py <模型目录>
输出：一行 `[PROBE] {json}`，包含 supported / causalClass / configClass。
"""
from __future__ import annotations

import json
import os
import sys

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")


def probe(path: str) -> dict:
    info: dict = {"path": path, "ok": False, "supported": None}
    try:
        import transformers
        from transformers import AutoConfig, AutoModelForCausalLM
    except Exception as exc:  # 依赖缺失不是"不能训练"的证据
        info.update(reason="缺少 transformers", detail=f"{type(exc).__name__}: {exc}"[:300])
        return info

    info["transformers"] = transformers.__version__
    try:
        cfg = AutoConfig.from_pretrained(path)
    except Exception as exc:
        # config 都解析不了，AutoModelForCausalLM 必然也加载不了：这是「确定不支持」，
        # 而不是「没结论」。ok=True 表示拿到了可据以判断的结论。
        info.update(
            ok=True,
            supported=False,
            reason="config 无法解析（当前 transformers 可能不认识该架构）",
            detail=f"{type(exc).__name__}: {exc}"[:300],
        )
        return info

    info["configClass"] = type(cfg).__name__
    info["modelType"] = getattr(cfg, "model_type", None)
    info["hasTextConfig"] = hasattr(cfg, "text_config")

    cls = None
    detail = None
    try:
        mapping = getattr(AutoModelForCausalLM, "_model_mapping", None)
        if mapping is not None:
            cls = mapping[type(cfg)]
    except Exception as exc:
        detail = f"{type(exc).__name__}: {exc}"[:200]

    if cls is None:
        getter = getattr(AutoModelForCausalLM, "_get_model_class", None)
        if callable(getter):
            try:
                cls = getter(cfg)
            except Exception as exc:
                detail = detail or f"{type(exc).__name__}: {exc}"[:200]

    info["causalClass"] = getattr(cls, "__name__", None)
    info["supported"] = cls is not None
    info["ok"] = True
    if not info["supported"]:
        info["reason"] = f"AutoModelForCausalLM 未注册 {info['configClass']} 的映射类"
    if detail:
        info["detail"] = detail
    return info


def main(argv: list[str]) -> int:
    if not argv:
        print("[PROBE] " + json.dumps({"ok": False, "reason": "缺少模型目录参数"}), flush=True)
        return 2
    try:
        result = probe(argv[0])
    except Exception as exc:  # 任何意外都要给出可读结论，而不是空输出
        result = {"ok": False, "reason": "探测异常", "detail": f"{type(exc).__name__}: {exc}"[:300]}
    print("[PROBE] " + json.dumps(result, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
