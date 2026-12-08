"""PEFT/transformers 训练适配器。

选型说明（与需求文档的差异，已记录在 docs/ARCHITECTURE.md ADR-007）：
需求首选 LLaMA-Factory，但目标环境是 transformers 5.26 + trl 1.19 + peft 0.22，
LLaMA-Factory 对 transformers 5.x 的兼容性未确认，强行安装会破坏已可用的训练环境。
因此首版用 transformers.Trainer + PEFT 直连，接口与 LLaMA-Factory 适配器一致，可随时替换。
"""
from __future__ import annotations

import json
import os
import re
import sys
from typing import Any

from .base import EngineStatus, TrainRequest, TrainingEngine

METRIC_PREFIX = "[FT-METRIC] "
INFO_PREFIX = "[FT-INFO] "


class PeftTrainerEngine(TrainingEngine):
    name = "transformers-peft"

    def check_available(self) -> EngineStatus:
        versions: dict[str, str | None] = {}
        for pkg in ("torch", "transformers", "peft", "datasets"):
            try:
                import importlib.metadata as md

                versions[pkg] = md.version(pkg)
            except Exception:
                versions[pkg] = None
        missing = [k for k, v in versions.items() if v is None]
        if missing:
            return EngineStatus(self.name, False, versions.get("transformers"), f"缺少依赖: {', '.join(missing)}")
        try:
            import peft  # noqa: F401,PLC0415
            import torch  # noqa: F401,PLC0415
            import transformers  # noqa: F401,PLC0415
        except Exception as exc:
            return EngineStatus(self.name, False, versions.get("transformers"), f"import 失败: {exc}")
        return EngineStatus(
            self.name,
            True,
            versions.get("transformers"),
            f"torch {versions.get('torch')} / peft {versions.get('peft')}",
        )

    def build_command(self, req: TrainRequest) -> list[str]:
        os.makedirs(req.output_dir, exist_ok=True)
        config_path = os.path.join(req.output_dir, "train_config.json")
        base = req.base or {}
        lora = req.lora or {}

        config: dict[str, Any] = {
            "model_path": req.model_path,
            "train_file": req.train_dataset,
            "eval_file": req.eval_dataset,
            "output_dir": req.output_dir,
            "method": req.method,
            "epochs": base.get("epochs", 1),
            "batch_size": base.get("batchSize", 1),
            "grad_accum": base.get("gradAccum", 1),
            "learning_rate": base.get("learningRate", 2e-4),
            "max_seq_len": base.get("maxSeqLen", 512),
            "warmup_ratio": base.get("warmupRatio", 0.0),
            "weight_decay": base.get("weightDecay", 0.0),
            "scheduler": base.get("scheduler", "cosine"),
            "seed": base.get("seed", 42),
            "logging_steps": base.get("loggingSteps", 1),
            "save_steps": base.get("saveSteps", 20),
            "eval_steps": base.get("evalSteps", 10),
            "save_total_limit": base.get("saveTotalLimit", 2),
            "dtype": base.get("dtype", "bfloat16"),
            "grad_checkpoint": bool(base.get("gradCheckpoint", True)),
            "template": "alpaca",
            "lora": {
                "rank": lora.get("rank", 8),
                "alpha": lora.get("alpha", 16),
                "dropout": lora.get("dropout", 0.05),
                "target_modules": lora.get("targetModules") or ["q_proj", "v_proj"],
                "bias": lora.get("bias", "none"),
            },
            "resume_from": req.resume_from,
            # 仅 qlora 生效；训练脚本据此构造 BitsAndBytesConfig
            "quant": req.quant if req.method == "qlora" else None,
        }
        with open(config_path, "w", encoding="utf-8") as fh:
            json.dump(config, fh, ensure_ascii=False, indent=2)

        script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "trainer_peft.py")
        return [sys.executable, script, config_path]

    _JSON = re.compile(r"^\{.*\}$")

    def parse_metrics(self, line: str) -> dict[str, float] | None:
        text = line.strip()
        if text.startswith(METRIC_PREFIX):
            try:
                raw = json.loads(text[len(METRIC_PREFIX) :])
            except json.JSONDecodeError:
                return None
            out: dict[str, float] = {}
            for key in ("step", "loss", "eval_loss", "lr", "epoch", "gpu_mem_mb", "gpu_util"):
                value = raw.get(key)
                if isinstance(value, (int, float)):
                    out[key] = float(value)
            return out or None

        # 兼容 transformers 原生日志：{'loss': 1.2, 'learning_rate': 1e-4, ...}
        if self._JSON.match(text) or text.startswith("{"):
            if "'loss'" not in text and '"loss"' not in text:
                return None
            pairs = re.findall(r"['\"](\w+)['\"]:\s*([-\d.eE+]+)", text)
            if not pairs:
                return None
            mapped: dict[str, float] = {}
            for key, value in pairs:
                try:
                    num = float(value)
                except ValueError:
                    continue
                if key == "learning_rate":
                    mapped["lr"] = num
                elif key in ("loss", "epoch", "step"):
                    mapped[key] = num
            return mapped or None
        return None

    def detect_checkpoints(self, output_dir: str) -> list[dict[str, Any]]:
        found: list[dict[str, Any]] = []
        if not os.path.isdir(output_dir):
            return found
        for entry in sorted(os.listdir(output_dir)):
            m = re.fullmatch(r"checkpoint-(\d+)", entry)
            if not m:
                continue
            path = os.path.join(output_dir, entry)
            if not os.path.isdir(path):
                continue
            resumable = os.path.exists(os.path.join(path, "adapter_config.json"))
            found.append(
                {
                    "path": path,
                    "step": int(m.group(1)),
                    "kind": "adapter",
                    "resumable": resumable,
                    "size_bytes": dir_size(path),
                }
            )
        return found

    def collect_artifacts(self, output_dir: str) -> list[dict[str, Any]]:
        artifacts: list[dict[str, Any]] = []
        adapter_dir = os.path.join(output_dir, "adapter")
        for name in ("adapter_model.safetensors", "adapter_config.json", "tokenizer_config.json"):
            path = os.path.join(adapter_dir, name)
            if os.path.exists(path):
                artifacts.append({"path": path, "kind": "adapter", "size_bytes": os.path.getsize(path)})
        return artifacts


def dir_size(path: str) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                continue
    return total
