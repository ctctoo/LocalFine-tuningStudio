# FineTune Studio

本地大语言模型微调工作台。目标是把「环境配置 → 数据准备 → 参数配置 → 训练观测 → 产物导出」收敛为一条可视化、可复现的工作流，同时支持 **Windows 原生** 与 **WSL 2** 两种运行环境。

> 当前状态：
> - **Phase 1 完成并实测**：环境探测、双 Runtime 抽象、uv/venv 环境管理、Worker 通信、SQLite、Dashboard。
> - **Phase 2 完成并实测**：模型目录识别（config/权重/adapter/tokenizer）、数据集导入校验（JSONL/JSON/CSV）、对话预览、train/val 划分与版本记录。
> - **WSL 为主训练路径**：文件系统与工具链探测全部经 Provider 在发行版内部执行；Windows 原生保留为备用。
> - **Phase 3 完成并端到端实测**：在 WSL 内用 torch 2.15+cu132 跑通 LoRA 训练，实时 loss 曲线、检查点保存与恢复、产物导出（adapter）。
>   引擎为 transformers + PEFT（非 LLaMA-Factory，理由见 ADR-007）。

**完整训练流程（环境 → 数据 → 参数 → 训练 → 监控 → 恢复）见 [`docs/TRAINING_WORKFLOW.md`](docs/TRAINING_WORKFLOW.md)。**

## 快速开始

前置：Node.js ≥ 22.13（依赖内置 `node:sqlite`）、Python 3.10–3.12、NVIDIA 驱动（可选）。

```bash
npm install

# 开发（Core + Vite 一起启动，热更新）
npm run dev
#   Core   : http://127.0.0.1:7317
#   前端   : http://127.0.0.1:5173

# 生产形态（Core 同时托管前端构建产物，单进程单端口）
npm run build
npm start
#   打开   : http://127.0.0.1:7317
```

环境自检：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/init-windows.ps1
```

WSL 内部自检（在发行版里执行）：`bash scripts/init-wsl.sh`

WSL 状态采集（生成 `wsl-probe.json`，用于确认训练链路是否就绪）：`scripts/wsl-probe.ps1`

## 架构

```
Vue 3 前端 ──HTTP 命令 + WebSocket 事件──►  Core（Node/TS）
                                            ├─ probes   系统/GPU/Python/uv/CUDA 探测
                                            ├─ providers Windows / WSL 运行时抽象
                                            ├─ env      uv / venv 环境生命周期
                                            ├─ store    SQLite + 迁移
                                            └─ ipc      Worker 进程监督（JSONL）
                                                    │ stdin/stdout
                                                    ▼
                                          Python Worker ──►  Training Engine Adapter
                                                            （首版 LLaMA-Factory）
```

- **前端不触碰 OS**：一切状态来自 Core；能力是否可用由 Provider 计算的 *Capability Matrix* 决定，UI 只做展示与禁用。
- **Windows / WSL 独立实现**：差异收敛在 `apps/host/src/providers/`，上层只依赖 `RuntimeProvider` 接口。
- **引擎可扩展**：`worker/ftstudio_worker/engines/base.py` 定义统一契约，引擎日志格式差异由 Adapter 吸收。
- **壳与业务解耦**：`src-tauri/` 只是窗口容器，业务在独立 Core 进程（决策见 `docs/ARCHITECTURE.md` ADR-001）。

## 目录

| 路径 | 说明 |
|---|---|
| `apps/desktop` | Vue 3 + TS + Pinia + Tailwind 前端 |
| `apps/host` | 桌面核心（探测 / Provider / 环境 / 模型与数据集服务 / SQLite / Worker 监督 / HTTP+WS） |
| `packages/protocol` | 事件协议、DTO、错误码、任务状态机（前后端共用） |
| `worker/` | Python Worker 与训练引擎适配层 |
| `src-tauri/` | Tauri 2 窗口壳（需 Rust 工具链） |
| `docs/` | 需求、架构、数据模型、协议、兼容性、开发计划、验证报告 |
| `scripts/` | 初始化脚本、开发编排、构建辅助 |

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm run dev` | Core + 前端并行启动 |
| `npm run build` | 构建协议包 → Core → 前端 |
| `npm start` | 启动 Core（托管已构建前端） |
| `npm run typecheck` | 全量 TS 类型检查（含 vue-tsc） |
| `npm run test` | 单元测试（Vitest） |
| `python -m compileall worker` | Python 字节码/语法检查 |

## 数据目录

默认 `%LOCALAPPDATA%\FineTuneStudio`，可用 `FT_DATA_DIR` 覆盖（便携/测试用）。

```
data/metadata.db      SQLite 元数据
environments/         各 Python 环境
models/ datasets/     模型与数据集
logs/ tasks/          运行日志与任务产物
core.lock             单实例锁
```

## 关键设计约束

- 外部命令一律 `spawn(cmd, args[])`，**从不** `shell: true`；带超时、退出码与输出采集。
- 探测状态区分六种：`not_installed / installed / incompatible / probe_failed / inaccessible / installing`；「没装」≠「跑失败」。
- 路径访问经 `assertWithinRoots()` 校验，`..` 穿越与越界返回 `FT-E9001`。
- 训练指标与日志分通道：指标入库可聚合，日志落盘按需分页。
- **不允许模拟训练**：无引擎/无环境时 UI 明确禁用并说明原因。

## 已知限制（本机实测）

| 限制 | 影响 |
|---|---|
| 无 Rust / MSVC 工具链 | `src-tauri` 未编译，桌面壳暂不可产出安装包；当前以 Core + 前端同源运行（功能等价） |
| `wsl.exe` 被本机安全策略（Program Blacklist）禁止 | WSL 运行时显示为「不可访问」，WSL 路径未做真机验证 |
| 未安装 uv | 环境创建自动降级 `python -m venv`（已验证可用） |
| 未安装 torch / LLaMA-Factory | 训练未开放：Phase 3 接入后需在项目环境中安装 |
| 本机无法访问 Hugging Face | 模型导入仅在"真实文件格式的结构体"上验证，未用公开权重实测；数据集的 Token 统计需 transformers，当前返回不可用 |

详见 `docs/VERIFICATION.md`。
