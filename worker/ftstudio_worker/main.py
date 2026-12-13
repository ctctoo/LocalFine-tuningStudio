"""Worker 主循环：握手、命令分发、事件发射、训练任务托管。

stdout 是协议通道。进入本函数后立即把 sys.stdout 重定向到 stderr，
再用捕获的原 stdout 构造 Emitter —— 这样任何第三方库的 print 都不会污染协议。
"""
from __future__ import annotations

import json
import math
import os
import platform
import sys
from typing import Any, Callable

from . import __version__
from .checks import environment_check
from .engines import DEFAULT_ENGINE, registry
from .engines.base import TrainRequest
from .eval_runner import EvalRunner
from .events import Emitter, log_stderr
from .runner import TaskRunner


def _capabilities() -> list[str]:
    caps: list[str] = ["dataset", "environment_check", "training", "batch_eval"]
    for name, engine_cls in registry.items():
        try:
            status = engine_cls().check_available()
            caps.append(f"engine:{name}:{'available' if status.available else 'missing'}")
        except Exception as exc:  # pragma: no cover
            log_stderr(f"engine {name} check failed: {exc}")
            caps.append(f"engine:{name}:error")
    return caps


def _engine_status() -> dict[str, Any]:
    items = []
    for name, engine_cls in registry.items():
        try:
            status = engine_cls().check_available()
            items.append(
                {
                    "name": status.name,
                    "available": status.available,
                    "version": status.version,
                    "reason": status.reason,
                }
            )
        except Exception as exc:
            items.append({"name": name, "available": False, "version": None, "reason": str(exc)})
    return {"engines": items}


def estimate_total_steps(train_path: str, base: dict[str, Any]) -> int:
    """按样本数与等效 batch 估算总步数；读不到文件返回 0（不编造）。"""
    try:
        with open(train_path, "r", encoding="utf-8") as fh:
            count = sum(1 for line in fh if line.strip())
    except Exception:
        return 0
    batch = int(base.get("batchSize", 1) or 1)
    accum = int(base.get("gradAccum", 1) or 1)
    epochs = float(base.get("epochs", 1) or 1)
    return int(math.ceil(count / max(1, batch * accum)) * epochs)


class Worker:
    def __init__(self, emitter: Emitter) -> None:
        self.emitter = emitter
        self.running = True
        self.runner = TaskRunner(emitter)
        self.eval_runner = EvalRunner(emitter)
        self._handlers: dict[str, Callable[[dict[str, Any], str], dict[str, Any] | None]] = {
            "ping": self._ping,
            "environment_check": self._env_check,
            "probe": self._probe,
            "start_task": self._start_task,
            "resume_task": self._resume_task,
            "stop_task": self._stop_task,
            "start_eval": self._start_eval,
            "stop_eval": self._stop_eval,
            "shutdown": self._shutdown,
        }

    # ------------------------------- handlers ------------------------------ #
    def _ping(self, payload: dict[str, Any], cmd_id: str) -> dict[str, Any]:
        return {"of": cmd_id, "payload": {"pong": True, "echo": payload or None}}

    def _env_check(self, _payload: dict[str, Any], cmd_id: str) -> dict[str, Any]:
        result = environment_check()
        self.emitter.emit("environment_check", result)
        return {"of": cmd_id, "payload": {"checks": len(result["checks"])}}

    def _probe(self, _payload: dict[str, Any], cmd_id: str) -> dict[str, Any]:
        status = _engine_status()
        self.emitter.emit("probe_result", status)
        return {"of": cmd_id, "payload": status}

    def _prepare(self, payload: dict[str, Any], cmd_id: str) -> tuple[Any, TrainRequest, int] | dict[str, Any]:
        task_id = str(payload.get("task_id") or "")
        if not task_id:
            return {"of": cmd_id, "payload": {"error_code": "FT-E2002", "message": "缺少 task_id"}}

        engine_name = str(payload.get("engine") or DEFAULT_ENGINE)
        engine_cls = registry.get(engine_name)
        if engine_cls is None:
            # 未指定引擎时挑一个真实可用的，避免把"没装引擎"当成"引擎坏了"
            for name, candidate in registry.items():
                try:
                    if candidate().check_available().available:
                        engine_name, engine_cls = name, candidate
                        break
                except Exception:
                    continue
        if engine_cls is None:
            return {"of": cmd_id, "payload": {"error_code": "FT-E2002", "message": "没有可用的训练引擎"}}

        config = payload.get("config") or {}
        paths = payload.get("paths") or {}
        for key in ("model", "train", "output"):
            if not paths.get(key):
                return {"of": cmd_id, "payload": {"error_code": "FT-E2002", "message": f"缺少路径: {key}"}}
            if not _exists(paths[key]):
                return {"of": cmd_id, "payload": {"error_code": "FT-E2002", "message": f"路径不可读: {paths[key]}"}}

        request = TrainRequest(
            task_id=task_id,
            method=str(config.get("method") or "lora"),
            model_path=str(paths["model"]),
            output_dir=str(paths["output"]),
            train_dataset=str(paths["train"]),
            eval_dataset=str(paths["val"]) if paths.get("val") else None,
            base=dict(config.get("base") or {}),
            lora=dict(config["lora"]) if config.get("lora") else None,
            quant=dict(config["quant"]) if config.get("quant") else None,
            resume_from=str(payload["resume_from"]) if payload.get("resume_from") else None,
        )
        return engine_cls(), request, estimate_total_steps(request.train_dataset, request.base)

    def _start_task(self, payload: dict[str, Any], cmd_id: str) -> dict[str, Any]:
        prepared = self._prepare(payload, cmd_id)
        if isinstance(prepared, dict):
            return prepared
        engine, request, total_steps = prepared
        task_id = request.task_id

        status = engine.check_available()
        if not status.available:
            self.emitter.emit(
                "task_failed",
                {"error_code": "FT-E2002", "message": f"引擎不可用: {status.reason}"},
                task_id,
            )
            return {"of": cmd_id, "payload": {"started": False, "engine": engine.name}}

        result = self.runner.start(task_id, engine, request, total_steps)
        return {
            "of": cmd_id,
            "payload": {"started": bool(result.get("started")), "engine": engine.name, "total_steps": total_steps},
        }

    def _resume_task(self, payload: dict[str, Any], cmd_id: str) -> dict[str, Any]:
        return self._start_task(payload, cmd_id)

    def _stop_task(self, payload: dict[str, Any], cmd_id: str) -> dict[str, Any]:
        mode = str(payload.get("mode") or "checkpoint")
        result = self.runner.stop(mode)
        return {"of": cmd_id, "payload": result}

    def _start_eval(self, payload: dict[str, Any], cmd_id: str) -> dict[str, Any]:
        eval_id = str(payload.get("eval_id") or "")
        if not eval_id:
            return {"of": cmd_id, "payload": {"started": False, "error_code": "FT-E2002", "message": "缺少 eval_id"}}
        if self.runner.is_running():
            return {"of": cmd_id, "payload": {"started": False, "error_code": "FT-E2001", "message": "训练任务运行中，不能同时评估"}}
        model = str(payload.get("model") or "")
        eval_file = str(payload.get("eval_file") or "")
        for key, path in (("model", model), ("eval_file", eval_file)):
            if not path or not _exists(path):
                return {"of": cmd_id, "payload": {"started": False, "error_code": "FT-E2002", "message": f"路径不可读: {key}={path}"}}
        runs = payload.get("runs") or []
        if not isinstance(runs, list) or not runs:
            return {"of": cmd_id, "payload": {"started": False, "error_code": "FT-E2002", "message": "缺少 runs"}}
        for run in runs:
            adapter = run.get("adapter") if isinstance(run, dict) else None
            if adapter and not _exists(str(adapter)):
                return {"of": cmd_id, "payload": {"started": False, "error_code": "FT-E2002", "message": f"Adapter 路径不可读: {adapter}"}}
        result = self.eval_runner.start(
            eval_id,
            model,
            eval_file,
            runs,
            int(payload.get("max_len") or 128),
            int(payload.get("gen_count") or 2),
        )
        return {"of": cmd_id, "payload": result}

    def _stop_eval(self, _payload: dict[str, Any], cmd_id: str) -> dict[str, Any]:
        return {"of": cmd_id, "payload": self.eval_runner.stop()}

    def _shutdown(self, _payload: dict[str, Any], cmd_id: str) -> dict[str, Any]:
        if self.runner.is_running():
            log_stderr("[worker] shutdown while training: stopping runner")
            self.runner.stop("checkpoint")
        if self.eval_runner.is_running():
            log_stderr("[worker] shutdown while evaluating: stopping eval runner")
            self.eval_runner.stop()
        self.running = False
        return {"of": cmd_id, "payload": {"bye": True}}

    # --------------------------------- loop -------------------------------- #
    def handle_line(self, line: str) -> None:
        text = line.strip()
        if not text:
            return
        try:
            message = json.loads(text)
        except json.JSONDecodeError as exc:
            self.emitter.emit("command_rejected", {"error_code": "FT-E9002", "message": f"非法 JSON: {exc}"})
            return

        if not isinstance(message, dict) or message.get("type") != "command":
            self.emitter.emit("command_rejected", {"error_code": "FT-E1001", "message": "非 command 消息"})
            return

        cmd_id = str(message.get("id") or "")
        command = str(message.get("command"))
        payload = message.get("payload") or {}
        handler = self._handlers.get(command)
        if handler is None:
            self.emitter.emit(
                "command_rejected",
                {"of": cmd_id, "error_code": "FT-E1001", "message": f"未知命令: {command}"},
            )
            return

        try:
            result = handler(payload, cmd_id)
        except Exception as exc:  # 命令内部异常不得让进程崩溃
            self.emitter.emit(
                "command_rejected",
                {"of": cmd_id, "error_code": "FT-E9002", "message": f"{type(exc).__name__}: {exc}"},
            )
            return

        if result is None:
            return
        event = "worker_pong" if command == "ping" else "command_accepted"
        self.emitter.emit(event, result)


def _exists(path: str) -> bool:
    try:
        return os.path.exists(path)
    except OSError:
        return False


def main(argv: list[str]) -> int:
    protocol_stream = sys.stdout
    sys.stdout = sys.stderr  # 保护协议通道

    protocol = 1
    for i, arg in enumerate(argv):
        if arg == "--protocol" and i + 1 < len(argv):
            try:
                protocol = int(argv[i + 1])
            except ValueError:
                protocol = 1

    if protocol != 1:
        protocol_stream.write(
            json.dumps(
                {
                    "v": protocol,
                    "event": "task_failed",
                    "payload": {"error_code": "FT-E5001", "message": "协议版本不兼容"},
                }
            )
            + "\n"
        )
        protocol_stream.flush()
        return 2

    emitter = Emitter(protocol_stream)
    emitter.emit(
        "worker_ready",
        {
            "pid": os.getpid(),
            "python": sys.executable,
            "version": platform.python_version(),
            "worker_version": __version__,
            "platform": platform.platform(),
            "capabilities": _capabilities(),
        },
    )
    log_stderr(f"[worker] ready python={sys.executable}")

    worker = Worker(emitter)
    try:
        for line in sys.stdin:
            worker.handle_line(line)
            if not worker.running:
                break
    except KeyboardInterrupt:  # pragma: no cover
        log_stderr("[worker] interrupted")
    finally:
        log_stderr("[worker] exiting")
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main(sys.argv[1:]))
