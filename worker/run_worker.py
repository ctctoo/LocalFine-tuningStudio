#!/usr/bin/env python
"""FineTune Studio Worker 入口。

约定：
- stdout 只允许输出 JSONL 协议事件（见 docs/PROTOCOL.md）
- 其余一切日志走 stderr
- 由 Core 通过 stdin 下发命令，进程退出即视为任务中断
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from ftstudio_worker.main import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
