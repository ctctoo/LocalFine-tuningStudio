#!/usr/bin/env bash
# WSL 训练环境初始化检查（在发行版内执行）
# 用法: bash scripts/init-wsl.sh
set -uo pipefail

ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$1"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$1"; FAILED=1; }

FAILED=0
echo "== FineTune Studio · WSL 前置检查 =="

# 1. 发行版信息
if [ -r /etc/os-release ]; then
  . /etc/os-release
  ok "发行版: ${PRETTY_NAME:-unknown}"
else
  warn "无法读取 /etc/os-release"
fi

# 2. WSL 版本（GPU 透传需要 WSL2）
if grep -qi microsoft /proc/version; then
  ok "运行在内核: $(uname -r)"
else
  warn "未检测到 WSL 标识，可能不是 WSL 环境"
fi

# 3. Python
if command -v python3 >/dev/null 2>&1; then
  PYVER=$(python3 -c 'import sys;print("%d.%d" % sys.version_info[:2])')
  MAJ=${PYVER%%.*}; MIN=${PYVER##*.}
  if [ "$MAJ" -eq 3 ] && [ "$MIN" -ge 10 ] && [ "$MIN" -le 12 ]; then
    ok "Python $PYVER"
  else
    warn "Python $PYVER（推荐 3.10-3.12，部分 wheel 覆盖不全）"
  fi
else
  bad "缺少 python3。安装: sudo apt update && sudo apt install -y python3 python3-venv python3-pip"
fi

# 4. venv 支持（Ubuntu/Debian 常需单独安装）
if python3 -c 'import venv' >/dev/null 2>&1; then
  ok "venv 模块可用"
else
  bad "缺少 venv 模块。安装: sudo apt install -y python3-venv"
fi

# 5. uv
if command -v uv >/dev/null 2>&1; then
  ok "uv $(uv --version 2>/dev/null | head -1)"
else
  warn "未安装 uv（将降级 python3 -m venv）。安装: curl -LsSf https://astral.sh/uv/install.sh | sh"
fi

# 6. GPU 透传
if command -v nvidia-smi >/dev/null 2>&1; then
  ok "nvidia-smi 可用: $(nvidia-smi --query-gpu=name --format=csv,noheader | head -1)"
else
  warn "发行版内无 nvidia-smi（宿主驱动未透传或未安装 CUDA toolkit 中的工具）"
fi

# 7. 磁盘
AVAIL=$(df -Pk / | awk 'NR==2 {printf "%.1f", $4/1024/1024}')
if awk "BEGIN{exit !($AVAIL >= 20)}"; then
  ok "根分区剩余 ${AVAIL} GB"
else
  warn "根分区剩余 ${AVAIL} GB（低于 20 GB，模型与检查点可能写入失败）"
fi

echo ""
if [ "$FAILED" -ne 0 ]; then
  echo "存在阻塞项，请处理后重试。"
  exit 1
fi
echo "检查完成。在应用中把该发行版作为 Runtime 使用前，请确认其为 WSL2 且状态为 Running。"
