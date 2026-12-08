from .base import CommandRejected, EngineStatus, TrainRequest, TrainingEngine
from .llama_factory import LlamaFactoryEngine
from .peft_trainer import PeftTrainerEngine

__all__ = [
    "CommandRejected",
    "EngineStatus",
    "TrainRequest",
    "TrainingEngine",
    "LlamaFactoryEngine",
    "PeftTrainerEngine",
    "registry",
    "DEFAULT_ENGINE",
]

# 注册顺序即探测顺序：优先使用目标环境里真实可用的那个
registry: dict[str, type[TrainingEngine]] = {
    "transformers-peft": PeftTrainerEngine,
    "llama-factory": LlamaFactoryEngine,
}

DEFAULT_ENGINE = "transformers-peft"
