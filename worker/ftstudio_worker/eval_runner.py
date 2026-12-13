"""批量评估运行器：以子进程驱动 tools/batch_eval.py，base / adapter 顺序执行。

与 TaskRunner 相同的模式：独立线程 + 子进程，主线程继续处理 stdin（否则 stop 无法下达）。
batch_eval.py 的 stdout 按行解析：`[RESULT]`/`[GEN]` 是结构化结果，其余进 eval_log。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from .events import Emitter, log_stderr

BATCH_EVAL_SCRIPT = Path(__file__).resolve().parent.parent / "tools" / "batch_eval.py"


class EvalRunner:
    def __init__(self, emitter: Emitter) -> None:
        self._emitter = emitter
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._proc: subprocess.Popen[str] | None = None
        self._stop_requested = False

    def start(
        self,
        eval_id: str,
        model: str,
        eval_file: str,
        runs: list[dict[str, Any]],
        max_len: int,
        gen_count: int,
    ) -> dict[str, Any]:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return {"started": False, "error_code": "FT-E2001", "message": "已有评估在运行"}
            if not BATCH_EVAL_SCRIPT.exists():
                return {"started": False, "error_code": "FT-E2002", "message": f"缺少评估脚本: {BATCH_EVAL_SCRIPT}"}
            self._stop_requested = False
            self._thread = threading.Thread(
                target=self._run,
                args=(eval_id, model, eval_file, runs, max_len, gen_count),
                daemon=True,
                name=f"eval-{eval_id}",
            )
            self._thread.start()
            return {"started": True, "eval_id": eval_id, "runs": len(runs)}

    def stop(self) -> dict[str, Any]:
        with self._lock:
            proc = self._proc
            self._stop_requested = True
        if proc is None or proc.poll() is not None:
            return {"stopped": False, "reason": "没有正在运行的评估进程"}
        try:
            proc.terminate()
        except Exception as exc:  # pragma: no cover
            log_stderr(f"[eval] terminate failed: {exc}")
        deadline = time.time() + 15
        while time.time() < deadline:
            if proc.poll() is not None:
                return {"stopped": True, "graceful": True}
            time.sleep(0.3)
        try:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
            else:
                proc.kill()
        except Exception as exc:  # pragma: no cover
            log_stderr(f"[eval] kill failed: {exc}")
        return {"stopped": True, "graceful": False}

    def is_running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    # -------------------------------- internals ------------------------------ #
    def _run(
        self,
        eval_id: str,
        model: str,
        eval_file: str,
        runs: list[dict[str, Any]],
        max_len: int,
        gen_count: int,
    ) -> None:
        self._emitter.emit("eval_started", {"eval_id": eval_id, "runs": len(runs)}, eval_id)
        for run in runs:
            variant = str(run.get("variant") or "base")
            adapter = str(run.get("adapter") or "none")
            cmd = [
                sys.executable,
                str(BATCH_EVAL_SCRIPT),
                model,
                adapter,
                eval_file,
                "--max-len",
                str(max_len),
                "--gen",
                str(gen_count),
            ]
            self._emitter.emit(
                "eval_log",
                {"level": "info", "message": f"[{variant}] 启动: {' '.join(cmd)}", "variant": variant},
                eval_id,
            )

            env = os.environ.copy()
            env.setdefault("PYTHONUNBUFFERED", "1")
            env.setdefault("TOKENIZERS_PARALLELISM", "false")
            env.setdefault("HF_HUB_OFFLINE", "1")
            env.setdefault("TRANSFORMERS_OFFLINE", "1")

            try:
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    stdin=subprocess.DEVNULL,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    bufsize=1,
                    env=env,
                )
            except Exception as exc:
                self._emitter.emit(
                    "eval_failed", {"error_code": "FT-E2002", "message": f"评估进程启动失败: {exc}"}, eval_id
                )
                return

            with self._lock:
                self._proc = proc

            try:
                assert proc.stdout is not None
                for raw in proc.stdout:
                    line = raw.rstrip("\r\n")
                    if line:
                        self._handle_line(eval_id, variant, line)
            finally:
                code = proc.wait()
                with self._lock:
                    self._proc = None

            if self._stop_requested:
                self._emitter.emit("eval_cancelled", {"variant": variant}, eval_id)
                return
            if code != 0:
                self._emitter.emit(
                    "eval_failed",
                    {"error_code": "FT-E2002", "message": f"评估进程退出码 {code}（{variant}）"},
                    eval_id,
                )
                return

        self._emitter.emit("eval_completed", {"variants": [str(r.get("variant") or "base") for r in runs]}, eval_id)

    def _handle_line(self, eval_id: str, variant: str, line: str) -> None:
        if line.startswith("[") and "] " in line:
            kind, _, rest = line[1:].partition("] ")
            try:
                payload = json.loads(rest)
            except json.JSONDecodeError:
                payload = None
            if isinstance(payload, dict):
                if kind == "RESULT":
                    self._emitter.emit("eval_result", {"variant": variant, **payload}, eval_id)
                    return
                if kind == "GEN":
                    self._emitter.emit("eval_generation", {"variant": variant, **payload}, eval_id)
                    return
                if kind in ("INFO", "WARN"):
                    level = "warn" if kind == "WARN" else "info"
                    self._emitter.emit("eval_log", {"level": level, "message": rest, "variant": variant}, eval_id)
                    return
        level = "error" if ("error" in line.lower() or "traceback" in line.lower()) else "info"
        self._emitter.emit("eval_log", {"level": level, "message": line, "variant": variant}, eval_id)