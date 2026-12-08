"""训练任务运行器：在 Worker 进程内以子进程方式驱动训练引擎。

设计要点：
- 训练在独立线程 + 独立子进程中执行，主线程继续处理 stdin 命令（否则 stop 无法下达）
- 引擎 stdout 统一按行处理：结构化指标 → training_progress，其余 → training_log
- 检查点通过轮询产出目录发现，不依赖引擎日志措辞
"""
from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from .engines.base import TrainRequest, TrainingEngine
from .events import Emitter, log_stderr


class TaskRunner:
    def __init__(self, emitter: Emitter) -> None:
        self._emitter = emitter
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._proc: subprocess.Popen[str] | None = None
        self._task_id: str | None = None
        self._stop_requested = False
        self._known_checkpoints: set[str] = set()
        self._output_dir: str | None = None

    # ------------------------------- public API ------------------------------ #
    def start(self, task_id: str, engine: TrainingEngine, request: TrainRequest, total_steps: int) -> dict[str, Any]:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return {"started": False, "reason": "已有任务在运行"}
            self._task_id = task_id
            self._stop_requested = False
            self._known_checkpoints = set()
            self._output_dir = request.output_dir
            self._thread = threading.Thread(
                target=self._run, args=(task_id, engine, request, total_steps), daemon=True, name=f"task-{task_id}"
            )
            self._thread.start()
            return {"started": True, "task_id": task_id}

    def stop(self, mode: str = "checkpoint") -> dict[str, Any]:
        with self._lock:
            proc = self._proc
            self._stop_requested = True
        if proc is None or proc.poll() is not None:
            return {"stopped": False, "reason": "没有正在运行的训练进程"}
        # 先礼后兵：terminate 让引擎有机会落盘，超时再 kill
        try:
            proc.terminate()
        except Exception as exc:  # pragma: no cover
            log_stderr(f"[runner] terminate failed: {exc}")
        deadline = time.time() + 15
        while time.time() < deadline:
            if proc.poll() is not None:
                return {"stopped": True, "mode": mode, "graceful": True}
            time.sleep(0.3)
        try:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
            else:
                proc.kill()
        except Exception as exc:  # pragma: no cover
            log_stderr(f"[runner] kill failed: {exc}")
        return {"stopped": True, "mode": mode, "graceful": False}

    def is_running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    # -------------------------------- internals ------------------------------ #
    def _run(self, task_id: str, engine: TrainingEngine, request: TrainRequest, total_steps: int) -> None:
        status = engine.check_available()
        if not status.available:
            self._emitter.emit(
                "task_failed",
                {"error_code": "FT-E2002", "message": f"引擎不可用: {status.reason}"},
                task_id,
            )
            return

        try:
            cmd = engine.build_command(request)
        except Exception as exc:
            self._emitter.emit(
                "task_failed", {"error_code": "FT-E2002", "message": f"训练配置生成失败: {exc}"}, task_id
            )
            return

        resolved = stable_engine_command(cmd)
        self._emitter.emit(
            "task_started",
            {
                "task_id": task_id,
                "total_steps": total_steps,
                "engine_version": status.version,
                "command": resolved,
            },
            task_id,
        )
        self._emitter.emit(
            "training_log",
            {"level": "info", "message": f"启动命令: {' '.join(resolved)}", "source": "runner"},
            task_id,
        )

        env = os.environ.copy()
        env.setdefault("PYTHONUNBUFFERED", "1")
        env.setdefault("TOKENIZERS_PARALLELISM", "false")

        try:
            proc = subprocess.Popen(
                resolved,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=env,
                cwd=request.output_dir,
            )
        except Exception as exc:
            self._emitter.emit("task_failed", {"error_code": "FT-E2002", "message": f"进程启动失败: {exc}"}, task_id)
            return

        with self._lock:
            self._proc = proc

        lines_since_ckpt_check = 0
        try:
            assert proc.stdout is not None
            for raw in proc.stdout:
                line = raw.rstrip("\r\n")
                if not line:
                    continue

                metrics = engine.parse_metrics(line)
                if metrics:
                    payload: dict[str, Any] = {
                        "step": int(metrics.get("step", 0)),
                        "total_steps": total_steps,
                    }
                    for key, out_key in (
                        ("loss", "loss"),
                        ("eval_loss", "eval_loss"),
                        ("learning_rate", "lr"),
                        ("lr", "lr"),
                        ("epoch", "epoch"),
                    ):
                        if key in metrics:
                            payload[out_key] = metrics[key]
                    self._emitter.emit("training_progress", payload, task_id)
                    self._emitter.emit(
                        "training_log", {"level": "info", "message": line, "source": "engine"}, task_id
                    )
                else:
                    level = "error" if ("error" in line.lower() or "traceback" in line.lower()) else "info"
                    self._emitter.emit("training_log", {"level": level, "message": line, "source": "engine"}, task_id)

                lines_since_ckpt_check += 1
                if lines_since_ckpt_check >= 5:
                    lines_since_ckpt_check = 0
                    self._scan_checkpoints(engine, task_id)
        finally:
            code = proc.wait()
            self._scan_checkpoints(engine, task_id)
            with self._lock:
                self._proc = None

            if self._stop_requested:
                self._emitter.emit(
                    "task_cancelled",
                    {
                        "stopped_at_step": 0,
                        "mode": "checkpoint",
                        "note": "已终止引擎进程；可从最近的检查点恢复",
                    },
                    task_id,
                )
            elif code == 0:
                artifacts = engine.collect_artifacts(request.output_dir) if hasattr(engine, "collect_artifacts") else []
                self._emitter.emit(
                    "task_completed",
                    {"final_loss": None, "artifacts": artifacts},
                    task_id,
                )
            else:
                self._emitter.emit(
                    "task_failed",
                    {
                        "error_code": "FT-E2002",
                        "message": f"引擎退出码 {code}",
                    },
                    task_id,
                )

    def _scan_checkpoints(self, engine: TrainingEngine, task_id: str) -> None:
        if not self._output_dir:
            return
        try:
            found = engine.detect_checkpoints(self._output_dir)
        except Exception:
            return
        for ckpt in found:
            key = str(ckpt.get("path"))
            if key in self._known_checkpoints:
                continue
            self._known_checkpoints.add(key)
            self._emitter.emit(
                "checkpoint_saved",
                {
                    "path": key,
                    "step": int(ckpt.get("step", 0)),
                    "kind": str(ckpt.get("kind", "adapter")),
                    "resumable": bool(ckpt.get("resumable", True)),
                    "size_bytes": int(ckpt.get("size_bytes", 0)),
                },
                task_id,
            )


def stable_engine_command(cmd: list[str]) -> list[str]:
    """确保引擎命令可执行：
    - 优先使用同环境内的可执行脚本（Scripts/xxx.exe）
    - 否则回退到 `python -m` / `python -c` 方式，避免依赖 PATH
    """
    exe = cmd[0]
    bindir = Path(sys.executable).parent
    candidates = [bindir / f"{exe}.exe", bindir / exe]
    for candidate in candidates:
        if candidate.exists():
            return [str(candidate), *cmd[1:]]

    if exe == "llamafactory-cli":
        return [
            sys.executable,
            "-c",
            "import sys; from llamafactory.cli import main; sys.exit(main())",
            *cmd[1:],
        ]
    return cmd
