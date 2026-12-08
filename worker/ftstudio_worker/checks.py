"""训练环境体检：全部基于真实 import / 包元数据，不做版本号伪造。"""
from __future__ import annotations

import importlib.metadata as md
import json
import sys
from typing import Any

REQUIRED = ("torch", "transformers", "peft", "accelerate")
OPTIONAL = ("bitsandbytes", "llamafactory", "llama_factory", "trl", "datasets", "unsloth")


def _pkg_version(name: str) -> str | None:
    for candidate in {name, name.replace("_", "-"), name.replace("-", "_")}:
        try:
            return md.version(candidate)
        except Exception:
            continue
    return None


def _check_package(name: str) -> dict[str, Any]:
    version = _pkg_version(name)
    return {
        "name": name,
        "status": "installed" if version else "not_installed",
        "version": version,
        "detail": None if version else "未安装",
    }


def _check_torch_cuda() -> dict[str, Any]:
    """torch 可导入但 CUDA 不可用是常见配置错误，必须单独报出。"""
    try:
        import torch  # noqa: PLC0415
    except Exception as exc:
        return {
            "name": "torch.cuda",
            "status": "not_installed",
            "version": None,
            "detail": f"{type(exc).__name__}: {exc}",
        }
    try:
        available = bool(torch.cuda.is_available())
        detail = {
            "cuda_available": available,
            "cuda_version": getattr(torch.version, "cuda", None),
            "device_count": torch.cuda.device_count() if available else 0,
            "devices": [
                {
                    "name": torch.cuda.get_device_name(i),
                    "total_mem_mb": round(torch.cuda.get_device_properties(i).total_memory / (1024**2)),
                }
                for i in range(torch.cuda.device_count())
            ] if available else [],
        }
        return {
            "name": "torch.cuda",
            "status": "installed" if available else "incompatible",
            "version": getattr(torch.version, "cuda", None),
            "detail": json.dumps(detail, ensure_ascii=False),
        }
    except Exception as exc:  # pragma: no cover - 驱动异常
        return {"name": "torch.cuda", "status": "probe_failed", "version": None, "detail": str(exc)}


def environment_check() -> dict[str, Any]:
    checks: list[dict[str, Any]] = [
        {"name": "python", "status": "installed", "version": sys.version.split()[0], "detail": sys.executable},
    ]
    for name in REQUIRED:
        checks.append(_check_package(name))
    for name in OPTIONAL:
        item = _check_package(name)
        if item["status"] == "installed":
            checks.append(item)
    checks.append(_check_torch_cuda())
    return {"checks": checks}
