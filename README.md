# FineTune Studio

> **本地大模型微调工作台** · Local LLM fine-tuning workbench
>
> 把「环境准备 → 数据校验 → 参数配置 → 训练监控 → 评估对比 → 产物合并 → 推理对话」收敛到一条可视化流程。
> 支持 Windows 原生与 WSL 2 双运行时，所有数字都来自真实运行，不提供模拟结果。

![Node](https://img.shields.io/badge/Node-%3E%3D22.13-339933?logo=node.js&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.10--3.12-3776AB?logo=python&logoColor=white)
![transformers](https://img.shields.io/badge/transformers-5.x-FFD21E)
![Platform](https://img.shields.io/badge/Windows%20%2B%20WSL2-0078D4)
![Status](https://img.shields.io/badge/status-experimental-orange)

![总览：环境探测、GPU 状态与任务进度](docs/screenshots/dashboard.png)

## 为什么做这个

微调工具链通常散落在命令行、脚本和笔记里：环境版本对不上、模板与训练不一致、训完不知道效果、
adapter 要手动合并才能用。FineTune Studio 把这些步骤做成一条可复查的工作流，并且刻意把
**「探测失败」「未安装」「不支持」** 显示成各自的状态，而不是统一显示为 0 或「可用」。

一个贯穿项目的原则：**能用事实验证的，就不要用字符串猜测**。
架构名 `ForConditionalGeneration` 既可能是可训练的 Qwen3.5 统一多模态配置，
也可能是无法按 CausalLM 加载的 Llava；项目因此改为让 `transformers` 自己的映射表回答，
静态规则只拦截「确定不行」的结构。

## 功能一览

| 阶段 | 能力 | 状态 |
|---|---|---|
| 环境 | 系统 / GPU / Python / CUDA / uv 探测，Windows 与 WSL 分别执行，uv/venv 环境创建与校验 | ✅ 实测 |
| 模型 | HF 目录识别（config / 权重 / tokenizer / adapter）、快照候选、参数量来源标注 | ✅ 实测 |
| 数据 | JSONL / JSON / CSV 导入、schema 识别、逐问题校验、train/val 划分与版本记录 | ✅ 实测 |
| 训练 | LoRA 训练、实时 loss 曲线、检查点保存与恢复、QLoRA 配置与依赖预检 | ✅ LoRA 实测；QLoRA 待 bnb |
| 评估 | 验证集真实 loss（teacher forcing）、base vs adapter 对比、逐样本生成 | ✅ 实测 |
| 产物 | 实验归档、Adapter 导出（sha256 manifest）、合并为独立模型并自检 | ✅ 实测 |
| 对比 | 同一组 Prompt 分别跑基座与 adapter，记录 tok/s 与模板 | ✅ 实测 |
| 推理 | **常驻进程 + 多轮对话 + 真流式输出 + 中途停止 + 模板切换** | ✅ 实测 |

![运行模型：常驻加载、流式回答与可中断生成](docs/screenshots/runner.png)

## 界面截图

![评估：base vs adapter 的真实 loss 对比](docs/screenshots/evaluations.png)

![模型库：架构、参数量来源与 Adapter 合并入口](docs/screenshots/models.png)

## 快速开始

前置：Node.js ≥ 22.13（依赖内置 `node:sqlite`）、npm。训练与推理还需要 NVIDIA GPU 和一个带
`torch` / `transformers` / `peft` 的 Python 环境（Windows 原生或 WSL 2 均可）。

```bash
npm install
npm run build
npm start
# 打开 http://127.0.0.1:7317
```

开发模式（Core + Vite 热更新）：

```bash
npm run dev
# Core: 7317  ·  前端: 5173
```

环境自检：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/init-windows.ps1
```

WSL 内部自检（在发行版里执行）：`bash scripts/init-wsl.sh`

也提供免安装的便携包生成脚本：`node scripts/package.mjs`，产出 `release/` 下可直接双击
`start.cmd` 的目录（数据写在包内 `data/`，不污染 `%LOCALAPPDATA%`）。

## 架构

```mermaid
flowchart LR
    UI[Vue 3 + Pinia] -- HTTP 命令 / WebSocket 事件 --> Core[Node.js Core]
    Core --> Store[(SQLite)]
    Core --> Provider[RuntimeProvider]
    Provider --> Win[Windows 原生]
    Provider --> WSL[WSL 2 发行版]
    Core -- 独立子进程 --> Worker[Python Worker]
    Core -- 独立长活进程 --> Runner[run_runner.py]
    Worker --> Engine[transformers + PEFT]
    Runner --> Engine
```

- **前端不碰 OS**：所有状态来自 Core；能力是否可用由 Provider 计算的 Capability Matrix 决定，UI 只负责展示与禁用。
- **进程隔离**：训练、合并、推理都是独立进程。7B 模型加载要几十秒，推理会话因此是长活进程，加载一次可连续对话。
- **事件与日志分通道**：指标入库可聚合，日志落盘按需查看；流式 token 走临时事件，不污染断线补发缓冲。
- **崩溃可恢复**：Core 重启会把中断的任务收敛为 `INTERRUPTED`，不会留下永远「运行中」的假状态。

## 几个值得说明的设计决定

**1. 禁止模拟。** 没有环境、缺依赖、权重不完整时，按钮禁用并写出原因，而不是点下去才报错。

**2. 能力判定分层。** 静态规则只拦「确定不行」；能否加载由 `AutoModelForCausalLM` 的真实映射回答
（`worker/tools/probe_arch.py`，只读 config）。这条规则先后修正了「Qwen3.5 不可训练」和
「Qwen3.5 无法合并」两次误报。

**3. 推理的停止不是杀进程。** `stop` 通过 `StoppingCriteria` 中断当前生成，模型仍驻留显存，
用户可以直接继续提问。杀进程等于让人重新等一次加载。

**4. 模板可查可切。** 回答跑偏或复读时，展开「实际 prompt」看模型真正收到的文本，
并在 auto / chat / alpaca 间切换——模板错配是 adapter 行为异常最常见的原因。

## 实测数据（节选）

| 场景 | 结果 |
|---|---|
| LoRA 训练（Qwen3.5-0.8B） | 22 步 / 68s，loss 4.5232 → 4.0097，1 个检查点 |
| 评估（tiny-llm） | base full loss 6.28104，adapter 6.23123，与训练 eval loss 6.2311 一致 |
| 流式推理（Qwen3.5-0.8B） | 加载 5.6s，42 tok / 14.8 tok/s，28 个流式帧；中断后 `stopped=true` |
| Adapter 合并 | 44.5s，产物自检通过，转换为 `Qwen3_5ForCausalLM` 后可独立加载对话 |
| 单测 | `npm test`：128 例通过 |

完整记录见 [`docs/VERIFICATION.md`](docs/VERIFICATION.md)，里面区分了「实测通过」「代码完成但未实测」「未开始」，不混为一谈。

## 文档索引

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 架构与 ADR 决策记录
- [`docs/TRAINING_WORKFLOW.md`](docs/TRAINING_WORKFLOW.md) — 完整训练流程
- [`docs/VERIFICATION.md`](docs/VERIFICATION.md) — 验证报告与真实缺陷记录
- [`docs/DEVELOPMENT_PLAN.md`](docs/DEVELOPMENT_PLAN.md) — 阶段交付清单
- [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) — 运行时与依赖兼容性

## 目录

| 路径 | 说明 |
|---|---|
| `apps/desktop` | Vue 3 + TS + Pinia + Tailwind 前端 |
| `apps/host` | Core（探测 / Provider / 环境 / 模型与数据集服务 / SQLite / 进程监督 / HTTP+WS） |
| `packages/protocol` | 事件协议、DTO、错误码、任务状态机（前后端共用） |
| `worker/` | Python Worker、训练引擎适配层与独立推理脚本 |
| `src-tauri/` | Tauri 2 窗口壳（需 Rust 工具链） |
| `scripts/` | 初始化、开发编排、回归与打包脚本 |

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm run build` | 构建协议包 → Core → 前端 |
| `npm run typecheck` | 全量 TypeScript 类型检查（含 vue-tsc） |
| `npm run test` | Vitest 单元测试 |
| `node scripts/verify-runner.mjs <模型名>` | 推理链路自检（加载 / 流式 / 多轮 / 中断 / 卸载） |
| `node scripts/package.mjs` | 生成可双击运行的便携包 |
| `python -m compileall worker` | Python 语法检查 |

## 数据目录

默认 `%LOCALAPPDATA%\FineTuneStudio`，可用 `FT_DATA_DIR` 覆盖（便携/测试用）。

```text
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

## 已知限制

| 限制 | 表现 |
|---|---|
| 无 Rust / MSVC 工具链 | `src-tauri` 未打包，当前以 Core 托管前端的单端口形态运行 |
| 未安装 bitsandbytes | QLoRA 4bit 训练不可选；能力矩阵会标记缺失并给出安装入口 |
| 显存 8GB | 7B 级模型需量化；实测覆盖 tiny 与 0.6–0.8B |
| 回答纯文本渲染 | 模型输出中的 Markdown 符号原样显示，不做排版 |
| Phase 5 未开始 | Unsloth、TRL/DPO、GGUF 导出、多卡、远程 Linux、OpenAI 兼容端点 |

截图来自 0.1.0 版本的真实运行界面，界面细节可能随版本变化。
