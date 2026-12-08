"""事件发射器：Worker 唯一的 stdout 出口。

为什么要集中：任何库的 print/警告都会污染 stdout，破坏 JSONL 行协议。
所有写 stdout 的行为必须经过本模块，其余输出一律重定向到 stderr。
"""
from __future__ import annotations

import json
import sys
import time
from typing import Any, IO

PROTOCOL_VERSION = 1


class Emitter:
    def __init__(self, stream: IO[str] | None = None) -> None:
        self._stream = stream if stream is not None else sys.stdout
        self._seq = 0

    def emit(self, event: str, payload: dict[str, Any] | None = None, task_id: str | None = None) -> None:
        self._seq += 1
        envelope: dict[str, Any] = {
            "v": PROTOCOL_VERSION,
            "event": event,
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + f".{int(time.time() % 1 * 1000):03d}Z",
            "seq": self._seq,
            "payload": payload or {},
        }
        if task_id:
            envelope["task_id"] = task_id
        line = json.dumps(envelope, ensure_ascii=False, default=_fallback)
        self._stream.write(line + "\n")
        self._stream.flush()

    def log(self, message: str, level: str = "info", source: str = "worker") -> None:
        self.emit("training_log", {"level": level, "message": message, "source": source})


def _fallback(value: Any) -> str:
    """不可序列化对象降级为字符串，绝不因日志对象导致事件丢失。"""
    try:
        return repr(value)
    except Exception:  # pragma: no cover - 极端情况
        return "<unserializable>"


def log_stderr(message: str) -> None:
    sys.stderr.write(message + "\n")
    sys.stderr.flush()
