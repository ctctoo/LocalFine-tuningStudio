"""训练引擎统一接口。

新增引擎只需实现本接口，不得复制任务管理系统（见 docs/ARCHITECTURE.md ADR）。
"""
from __future__ import annotations

import abc
from dataclasses import dataclass, field
from typing import Any


@dataclass
class TrainRequest:
    task_id: str
    method: str  # lora | qlora | full
    model_path: str
    output_dir: str
    train_dataset: str
    eval_dataset: str | None = None
    base: dict[str, Any] = field(default_factory=dict)
    lora: dict[str, Any] | None = None
    quant: dict[str, Any] | None = None
    resume_from: str | None = None


@dataclass
class EngineStatus:
    name: str
    available: bool
    version: str | None
    reason: str | None = None


class CommandRejected(Exception):
    def __init__(self, error_code: str, message: str) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.message = message


class TrainingEngine(abc.ABC):
    """所有适配器必须实现的最小契约（需求 FR-TRAIN-10）。"""

    name: str = "base"

    @abc.abstractmethod
    def check_available(self) -> EngineStatus:
        """引擎是否可用（真实 import / 可执行文件检查）。"""

    @abc.abstractmethod
    def build_command(self, req: TrainRequest) -> list[str]:
        """把统一配置转换为引擎命令（参数数组，禁止拼接 shell 字符串）。"""

    @abc.abstractmethod
    def parse_metrics(self, line: str) -> dict[str, float] | None:
        """从引擎输出行解析结构化指标；无法解析返回 None。"""

    def detect_checkpoints(self, output_dir: str) -> list[dict[str, Any]]:
        raise NotImplementedError

    def collect_artifacts(self, output_dir: str) -> list[dict[str, Any]]:
        raise NotImplementedError
