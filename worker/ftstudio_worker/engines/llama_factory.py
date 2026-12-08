"""LLaMA-Factory 适配器（首版引擎，见需求 FR-TRAIN-10）。

职责边界：
- 把统一配置翻译成 LLaMA-Factory 的 YAML
- 从该引擎的输出中解析指标（不同引擎日志格式差异由本层吸收）
- 检查点与产物识别
不负责：进程管理、任务状态机、日志落盘（这些属于 Core / Worker 主循环）。
"""
from __future__ import annotations

import importlib.metadata as md
import json
import os
import re
from typing import Any

from .base import EngineStatus, TrainRequest, TrainingEngine


class LlamaFactoryEngine(TrainingEngine):
    name = "llama-factory"

    def check_available(self) -> EngineStatus:
        version = None
        for pkg in ("llamafactory", "llama_factory", "llama-factory"):
            try:
                version = md.version(pkg)
                break
            except Exception:
                continue
        try:
            import llamafactory  # noqa: F401,PLC0415

            installed = True
        except Exception as exc:
            return EngineStatus(self.name, False, version, f"import llamafactory 失败: {exc}")
        return EngineStatus(self.name, installed, version, None)

    def build_command(self, req: TrainRequest) -> list[str]:
        """生成参数数组；配置经 YAML 文件传递，避免超长参数与转义问题。"""
        config_path = os.path.join(req.output_dir, "llamafactory_config.yaml")
        os.makedirs(req.output_dir, exist_ok=True)
        with open(config_path, "w", encoding="utf-8") as fh:
            fh.write(dump_yaml(self._to_config(req)))
        return ["llamafactory-cli", "train", config_path]

    def _to_config(self, req: TrainRequest) -> dict[str, Any]:
        base = req.base or {}
        lora = req.lora or {}
        quant = req.quant or {}

        cfg: dict[str, Any] = {
            "stage": "sft",
            "do_train": True,
            "model_name_or_path": req.model_path,
            "dataset_dir": os.path.dirname(req.train_dataset),
            "dataset": dataset_key(req.train_dataset),
            "output_dir": req.output_dir,
            "overwrite_output_dir": True,
            "per_device_train_batch_size": base.get("batchSize", 1),
            "gradient_accumulation_steps": base.get("gradAccum", 8),
            "learning_rate": base.get("learningRate", 2e-4),
            "num_train_epochs": base.get("epochs", 3),
            "max_seq_length": base.get("maxSeqLen", 2048),
            "warmup_ratio": base.get("warmupRatio", 0.03),
            "weight_decay": base.get("weightDecay", 0.0),
            "lr_scheduler_type": base.get("scheduler", "cosine"),
            "optim": base.get("optimizer", "adamw_torch"),
            "seed": base.get("seed", 42),
            "logging_steps": base.get("loggingSteps", 5),
            "save_steps": base.get("saveSteps", 100),
            "report_to": "none",
            "fp16": False,
            "bf16": True,
        }
        if req.eval_dataset:
            cfg["val_size"] = 0.0
            cfg["eval_dataset"] = dataset_key(req.eval_dataset)
            cfg["per_device_eval_batch_size"] = base.get("batchSize", 1)
            cfg["eval_strategy"] = "steps"
            cfg["eval_steps"] = base.get("evalSteps", cfg["save_steps"])

        if req.method in ("lora", "qlora"):
            cfg["finetuning_type"] = "lora"
            cfg["lora_rank"] = lora.get("rank", 8)
            cfg["lora_alpha"] = lora.get("alpha", 16)
            cfg["lora_dropout"] = lora.get("dropout", 0.05)
            cfg["lora_target"] = lora.get("targetModules", ["all"])[0] if lora.get("targetModules") else "all"
            cfg["bias"] = lora.get("bias", "none")

        if req.method == "qlora":
            cfg["quantization_bit"] = 4
            cfg["quantization_method"] = quant.get("quantType", "nf4")
            cfg["double_quantization"] = bool(quant.get("doubleQuant", True))
            cfg["compute_dtype"] = quant.get("computeDtype", "bfloat16")
            cfg["quantization_type"] = "bnb"

        if req.resume_from:
            cfg["resume_from_checkpoint"] = req.resume_from
        return cfg

    _DICT_METRIC = re.compile(r"\{[^{}]*'loss'[^{}]*\}")
    _KV = re.compile(r"'(\w+)':\s*([-\d.eE+]+)")
    _STEP_LOSS = re.compile(r"step\s+(\d+).*?loss[:\s]+([-\d.eE+]+)", re.IGNORECASE)

    def parse_metrics(self, line: str) -> dict[str, float] | None:
        text = line.strip()
        dict_match = self._DICT_METRIC.search(text)
        if dict_match:
            out: dict[str, float] = {}
            for key, value in self._KV.findall(dict_match.group(0)):
                try:
                    out[key] = float(value)
                except ValueError:
                    continue
            return out or None
        step_match = self._STEP_LOSS.search(text)
        if step_match:
            try:
                return {"step": float(step_match.group(1)), "loss": float(step_match.group(2))}
            except ValueError:
                return None
        return None

    def detect_checkpoints(self, output_dir: str) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        if not os.path.isdir(output_dir):
            return result
        for entry in sorted(os.listdir(output_dir)):
            m = re.fullmatch(r"checkpoint-(\d+)", entry)
            if not m:
                continue
            path = os.path.join(output_dir, entry)
            if not os.path.isdir(path):
                continue
            resumable = all(
                os.path.exists(os.path.join(path, name)) for name in ("adapter_config.json", "adapter_model.safetensors")
            )
            result.append(
                {
                    "path": path,
                    "step": int(m.group(1)),
                    "kind": "adapter",
                    "resumable": resumable,
                    "size_bytes": dir_size(path),
                }
            )
        return result

    def collect_artifacts(self, output_dir: str) -> list[dict[str, Any]]:
        artifacts: list[dict[str, Any]] = []
        for name in ("adapter_model.safetensors", "adapter_config.json"):
            path = os.path.join(output_dir, name)
            if os.path.exists(path):
                artifacts.append({"path": path, "kind": "adapter", "size_bytes": os.path.getsize(path)})
        return artifacts


def dataset_key(path: str) -> str:
    """LLaMA-Factory 用 dataset 文件名（去扩展名）作为数据集标识。"""
    base = os.path.basename(path)
    return base.rsplit(".", 1)[0]


def dir_size(path: str) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                continue
    return total


def dump_yaml(config: dict[str, Any]) -> str:
    """极简 YAML 序列化（仅标量/布尔/列表），避免引入 PyYAML 依赖。"""
    lines: list[str] = []
    for key, value in config.items():
        if isinstance(value, bool):
            lines.append(f"{key}: {'true' if value else 'false'}")
        elif isinstance(value, (int, float)):
            lines.append(f"{key}: {value}")
        elif isinstance(value, (list, tuple)):
            rendered = json.dumps(list(value), ensure_ascii=False)
            lines.append(f"{key}: {rendered}")
        elif value is None:
            lines.append(f"{key}: null")
        else:
            text = str(value).replace("\\", "/")
            if any(ch in text for ch in ":#{}[],&*?|>'\"%@`"):
                text = '"' + text.replace('"', '\\"') + '"'
            lines.append(f"{key}: {text}")
    return "\n".join(lines) + "\n"
