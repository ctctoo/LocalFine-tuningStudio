"""FineTune Studio Python Worker。

分层：
- main        命令循环与分发
- events      JSONL 事件发射（唯一 stdout 出口）
- checks      训练环境体检
- engines     训练引擎适配器（统一接口）
- data        数据集处理（Phase 2）
"""

__version__ = "0.1.0"
PROTOCOL_VERSION = 1
