# 兼容性矩阵 (COMPATIBILITY)

## 1. 本机实测基线（2026-12-08）

| 项 | 实测值 | 来源 |
|---|---|---|
| OS | Windows 11 专业工作站版，build 10.0.26300 | `Win32_OperatingSystem` |
| GPU | NVIDIA GeForce RTX 4070 Laptop GPU | `nvidia-smi` |
| 显存 | 8188 MiB | `nvidia-smi --query-gpu=memory.total` |
| 驱动 | 621.40 | `nvidia-smi --query-gpu=driver_version` |
| Node | v22.23.4 | `node -v` |
| npm | 10.9.9 | `npm -v` |
| 系统 Python | 3.13.14 | `python --version` |
| uv | **未安装** | `uv --version` → 127 |
| Rust / Cargo | **未安装** | `cargo --version` → 127 |
| MSVC Build Tools | **未安装** | `vswhere.exe` 不存在 |
| WSL | **无法验证** | `wsl.exe` 调用被当前执行环境安全策略拦截 |

> 注：本机 `python` 解析到 WorkBuddy 内置解释器（3.13.12/3.13.14）。应用实际运行时通过 `py -0p`、`where python`、`%LOCALAPPDATA%\Programs\Python\*` 多路枚举，不用单一 PATH 结果下结论。

## 1.1 实机 WSL 基线（2026-12-08 实测，通过 UNC 只读探测）

| 项 | 实测值 | 来源 |
|---|---|---|
| 发行版 | `Ubuntu`（WSL2） | `\\wsl.localhost\Ubuntu\` 可访问 |
| 已有训练环境 | `/home/<user>/pytorch`（uv 项目，venv 在 `.venv`） | 目录结构 + `pyvenv.cfg` |
| Python | 3.11（uv 托管 `cpython-3.11-linux-x86_64-gnu`） | `pyvenv.cfg` |
| uv | 0.13.13 | `pyvenv.cfg` 的 `uv =` 字段 |
| torch | **2.15.0+cu132（CUDA 13.2）** | `torch/version.py` 的 `cuda` 字段 |
| transformers / peft / accelerate | 5.26.0 / 0.22.0 / 1.16.0 | `.dist-info` |
| trl / datasets | 1.19.0 / 5.2.0 | `.dist-info` |
| bitsandbytes | **未安装** | 无 `.dist-info` |
| llamafactory | **未安装** | 无 `.dist-info` |

**推论**：
- LoRA 训练条件已具备（torch+CUDA+peft+transformers+accelerate+trl）。
- **QLoRA 不可用**（缺 bitsandbytes），UI 必须按此禁用 4bit 选项。
- LLaMA-Factory 未安装；`trl` 已就绪 → 首版训练引擎建议走 TRL/PEFT，而不是强行安装 LLaMA-Factory
  去改动 transformers 5.26 这套已可用的依赖。

## 2. 能力矩阵

矩阵**数据驱动**（`packages/protocol/src/capability.ts`），由 Provider 在探测后填充，前端据此禁用控件并展示原因。禁止硬编码 if-else 判断平台。

> **定位**：真实训练以 **WSL 2 为主路径**（CUDA 工具链、bitsandbytes、编译环境更可靠）；
> Windows 原生保留为无 WSL 机器与快速冒烟场景。

| 能力 | windows-native | wsl |
|---|---|---|
| 基础探测 | ✅ | ✅（需 wsl.exe 可用） |
| Python 环境创建 | ✅ venv / uv | ✅ |
| PyTorch CUDA 训练 | ✅ 需 CUDA 版 wheel | ✅ 需发行版内驱动映射 |
| bitsandbytes 4bit（QLoRA） | ⚠️ 需 Windows 预编译 wheel；否则不可用 | ✅ 通常可用 |
| flash-attn | ❌ Windows 一般不提供 | ⚠️ 视 CUDA 版本编译 |
| LLaMA-Factory | ✅ | ✅ |
| 路径映射 | n/a | ✅ 双向映射（仅 `/mnt/<盘>` 可逆） |
| 长路径（>260） | ⚠️ 需 `\\?\` 前缀 | ✅ |
| 环境目录位置 | 数据目录 | 发行版 `$HOME/.finetune-studio/environments` |
| 训练 I/O | 原生 | ext4（避免 /mnt 的 9p 开销） |

**结论：QLoRA 在 Windows 原生默认标记为"条件可用"**，UI 必须显示原因（bitsandbytes 缺失），而不是把 4bit 选项当作可用配置。

## 3. 关键兼容性规则

1. **CUDA wheel 与驱动**：torch cu121/cu124 需驱动 ≥ 对应最低版本。驱动 621.40（本机）满足当前所有 cu12x wheel。
2. **Python 版本**：训练环境推荐 3.10–3.12。3.13 部分 wheel（bitsandbytes、flash-attn）覆盖不全 → 环境创建时对 3.13 打 `warning`，不阻断。
3. **WSL 与 Windows 路径**：`D:\data\x.jsonl` ↔ `/mnt/d/data/x.jsonl`。反向映射仅对 `/mnt/<盘>/` 有效；WSL 内部路径（`/home/...`）无 Windows 等价路径，映射函数必须返回 `null` 而非伪造。
4. **显存**：7B 模型 QLoRA（4bit）约需 6–8 GB；本机 8188 MiB 属于"临界"，UI 预检查应提示风险等级而非直接放行。
5. **磁盘**：模型与检查点体积大，环境创建前检查剩余空间并给阈值告警（< 20 GB）。

## 4. 未能在本机验证的项（如实记录）

- WSL Provider 的真实执行路径：`wsl.exe` 被拦截，仅完成代码与单元测试（路径映射、参数构造），未做真实发行版交互。
- Tauri 打包产物：Rust 与 MSVC 缺失且安装被策略拦截，未编译（见 ADR-001）。
- Windows 原生 bitsandbytes 4bit：本机未安装该 wheel，QLoRA 走 WSL 或降级 LoRA。
