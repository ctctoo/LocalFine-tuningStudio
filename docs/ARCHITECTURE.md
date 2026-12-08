# 架构设计 (ARCHITECTURE)

## 1. 分层

```
┌──────────────────────────────────────────────────────────┐
│ Presentation  apps/desktop — Vue 3 + TS + Pinia + Router  │
│  只负责渲染与交互，不直接触碰 OS；一切数据来自 Core API     │
└───────────────────────────┬──────────────────────────────┘
                            │ HTTP (command) + WebSocket (event)
┌───────────────────────────┴──────────────────────────────┐
│ Desktop Core  apps/host — Node 22 + TS                    │
│  probe / provider / env / store(SQLite) / supervisor      │
│  / event bus / task orchestration                         │
└───────────────────────────┬──────────────────────────────┘
                            │ stdin/stdout JSONL
┌───────────────────────────┴──────────────────────────────┐
│ Worker  worker/ — Python 3.10+                            │
│  dataset / train / eval / export                          │
└───────────────────────────┬──────────────────────────────┘
                            │ Python API (in-process)
┌───────────────────────────┴──────────────────────────────┐
│ Engine Adapter  llama-factory / transformers+peft / ...   │
└──────────────────────────────────────────────────────────┘
```

四条硬边界：**前端不得直接依赖 Windows/Linux 实现**、**Core 不得内联某训练框架细节**、**Worker 不得假设自己是唯一引擎**、**引擎日志格式差异由 Adapter 吸收**。

## 2. 模块职责

### 2.1 apps/desktop
- `views/` 页面（Dashboard / Models / Datasets / Training / Tasks / Experiments / Environments / Settings）
- `stores/` Pinia：`system` `environments` `tasks` `events`
- `api/` Core 客户端：HTTP 命令 + WS 事件订阅，断线自动重连并做快照补拉
- `components/` 统一 card / table / badge / modal / form / empty / skeleton

### 2.2 apps/host（Desktop Core）
| 目录 | 职责 |
|---|---|
| `probes/` | 无状态探测器：os / python / uv / torch / cuda / gpu / deps。只读、可缓存、结果带 evidence（命令、退出码、原始输出摘要） |
| `providers/` | `RuntimeProvider` 实现：`windows-native` / `wsl`。负责 exec、spawn、路径解析与映射、能力矩阵 |
| `env/` | 环境生命周期：创建、安装依赖、校验、修复、模板复用与兼容性判定 |
| `store/` | SQLite 连接、迁移执行器、仓储层（repo） |
| `ipc/` | WorkerSupervisor：进程生命周期、行协议编解码、事件校验、退出检测、孤儿清理 |
| `tasks/` | 任务状态机、检查点登记、恢复策略 |
| `api/` | HTTP 路由 + WS 通道，统一错误映射为错误码 |
| `events/` | 事件总线：worker → bus → WS（带 seq、环形缓冲用于补发） |

### 2.3 worker/
- `ftstudio_worker/main.py` 握手与命令循环
- `ftstudio_worker/events.py` 事件发射器（统一 schema，禁止 print 裸日志）
- `ftstudio_worker/engines/base.py` `TrainingEngine` 抽象（convert_config / start / stop / parse_metrics / detect_checkpoints / collect_artifacts）
- `ftstudio_worker/engines/llama_factory.py` 首版实现
- `ftstudio_worker/data/` 数据集校验与 token 统计

## 3. 关键设计决策（ADR）

### ADR-001 桌面壳与核心进程的部署形态

**背景**：需求指定 Tauri 2 + Rust 核心。实测本机 **无 Rust/Cargo、无 MSVC 构建工具**，且 `winget install` 与 `wsl.exe` 调用均被当前执行环境的安全策略拦截，无法在本机完成 Rust 侧编译与运行验证。

**决策**：把"桌面核心"实现为**独立的本地 Core 守护进程（Node + TS）**，桌面壳（Tauri 2）退化为纯窗口容器：启动 Core → 加载前端。Core 通过 HTTP/WS 暴露命令与事件，前端不感知承载它的壳。

**理由**：
1. 需求同时要求"真实可验证、不得伪造测试通过"。交付无法 `cargo check` 的 Rust 业务代码，比不交付更糟。
2. Core 的业务本质是**进程编排 + 文件系统 + SQLite + 事件转发**，与壳语言无关；壳只承担窗口、托盘、打包。
3. 前端与 Core 的契约（`PROTOCOL.md`）已显式定义，未来若引入 Rust 核心，只需让 Rust 实现同一契约，前端零改动。

**影响**：
- 收益：Phase 1 可在本机**真实运行并验证**；技术栈（Vue3/TS/Pinia/Tailwind/SQLite/uv/PyTorch/PEFT/LLaMA-Factory）全部保留。
- 代价：进程模型由一进程（Tauri）变为两进程（壳 + Core）；打包时需 sidecar 方式分发 Node 运行时（或改用 `bun build --compile` / Node SEA）。
- 迁移路径：`src-tauri/` 已就位最小壳工程；工具链可用后 `npm run tauri build` 即可产出安装包。

**状态**：Accepted（有条件——受本机工具链限制）。

### ADR-002 SQLite 驱动

用 Node 22 内置 `node:sqlite`（`DatabaseSync`），零原生编译、零 Node 版本 ABI 风险；代价是标记为 experimental。封装在 `store/driver.ts` 单点，若未来需换 `better-sqlite3`，只改此文件。要求 Node ≥ 22.13。

### ADR-003 通信协议

Core↔Worker 用 **stdin/stdout 上的 JSONL**（需求 §4.3 指定），不用 HTTP/gRPC：无端口冲突、无额外鉴权面、进程退出天然可感知。前端↔Core 用 **HTTP 取快照 + WS 推事件**，因为前端需要断线重连与增量补发。

### ADR-004 指标与日志分离

`training_progress`（结构化指标，高频、可聚合、入库）与 `training_log`（文本行，低频归档、按需分页读取）**不同通道**。日志落盘 `tasks/<id>/train.log`，DB 只存偏移索引，避免日志进库撑爆。

### ADR-005 Provider 与 Capability Matrix

OS 差异收敛在 Provider，但"某功能是否可用"不写 if-else 硬编码，而是由 **CapabilityMatrix** 数据驱动：`{capability, supported, reason, evidence}`。前端据此禁用控件并展示原因，满足 FR-TRAIN-01"不支持的参数不得伪装可用"。

### ADR-006 文件系统与探测必须经 Provider（WSL 为主路径）

**背景**：早期实现里，环境管理直接用宿主 `fs.existsSync` / `fs.rmSync` / `node:fs` 判断目录。
这在 Windows 原生成立，但在 WSL 下**根本错误**：训练环境位于发行版内部（ext4），宿主看不到；
若强行把环境放到 `/mnt/d/...`，训练 I/O 会走 9p 协议，模型加载与检查点写入明显变慢。

**决策**：
1. 所有文件系统操作抽象为 `RuntimeFs`（exists / isDirEmpty / mkdirp / remove / readText / list），
   Windows 用 `node:fs`，WSL 用 `sh -c 'test -e "$1"'`、`mkdir -p`、`rm -rf`、`head -c`、`ls -1`
   —— 路径以 argv 传入常量脚本的 `$1`，不做字符串拼接。
2. 探测分两层：宿主级 `ProbeReport`（OS/GPU/驱动）与 **runtime 级 `RuntimeProbe`**
   （Python/uv/pip/torch+CUDA/引擎/`$HOME`）。WSL 的 runtime probe **必须进发行版执行**，
   绝不复用宿主结果，否则能力矩阵会对用户撒谎。
3. 环境默认位置：WSL 落在 `$HOME/.finetune-studio/environments/<name>`；Windows 落在数据目录。
4. 运行时可用性：WSL2 且非安装中即可用 —— `Stopped` 状态是正常的，`wsl.exe` 会自动拉起，
   不能因为没运行就判死。

**影响**：环境创建/删除/校验不再依赖宿主路径存在性；WSL 路径在 UI 上显示 Linux 路径，
"在资源管理器中打开"仅对 `/mnt/<盘>` 映射路径可用，其余返回 null 而不是伪造。

**状态**：Accepted（代码完成；因本机 wsl.exe 被安全策略阻止，尚未真机联调）。

### ADR-007 首版训练引擎：transformers + PEFT（而非 LLaMA-Factory）

**背景**：需求首选 LLaMA-Factory。但目标环境实测为：Python 3.11 / torch 2.15.0+cu132（CUDA 13.2）/
transformers **5.26.0** / peft 0.22.0 / accelerate 1.16.0 / trl 1.19.0，**未安装 llamafactory**。

**决策**：首版实现 `transformers-peft` 引擎（`Transformer Trainer` 路线改为手写训练循环），
LLaMA-Factory 适配器保留但不作为默认。

**理由**：
1. LLaMA-Factory 对 transformers 5.x 的支持未确认；为它改动动依赖，会破坏用户已可用的训练环境。
2. 目标环境已具备全部所需依赖，零安装即可跑通闭环。
3. 引擎接口不变（`TrainingEngine`），后续接入 LLaMA-Factory 或 Unsloth 时前端与 Core 无需改动。

**实现选择：不用 `transformers.Trainer`**
实测在 transformers 5.26 + accelerate 下，Trainer 在首步长时间无进展（>80s 且 GPU 持续占用），
根因是 5.x 会在首次前向尝试从 HF 拉取 `kernels-community/rotary` 内核（离线环境长时间阻塞后抛错）。
因此改为：关闭 kernels 后端（`model.set_use_kernels(False)` + `HF_HUB_OFFLINE=1`）+
**手写训练循环**（AdamW / 梯度累积 / 余弦调度 / 定期存检查点 / 逐步发指标）。
代价是要自己维护这些逻辑；收益是行为确定、指标时机可控、不随框架版本漂移。

**状态**：Accepted（已实测跑通，见 VERIFICATION §2.8）。

### ADR-008 训练进程的部署方式

训练以「Worker 内的子进程」运行，且 Worker 本身运行在训练环境里（WSL venv 的 python）：

```
Core ──(spawn wsl.exe -d Ubuntu -- <venv>/bin/python run_worker.py)──► Worker
                                                                        │ spawn(sys.executable, trainer_peft.py, cfg.json)
                                                                        ▼
                                                                   Trainer 子进程（GPU）
```

原因：训练环境与宿主解释器不同；训练崩溃不能带走 Worker；停止训练需要能精确杀掉训练进程树。

## 4. 进程与生命周期

| 场景 | 策略 |
|---|---|
| Core 启动 | 校验单实例（锁文件 + 端口）；执行 DB 迁移；扫描 `RUNNING` 态任务，标记为 `interrupted` 待恢复 |
| Worker 启动 | Provider.spawn → 等待 `worker_ready` 握手（超时 30s）→ 才允许下发命令 |
| Worker 崩溃 | 非零退出码 → 任务 `FAILED`，附带 stderr 尾部与错误码；有检查点则提供 `resume` |
| Core 关闭 | 向 Worker 发 `shutdown`，宽限 10s 未退则强杀（含子进程树）；写入任务状态 |
| 应用异常退出 | 下次启动按"孤儿进程登记表"（pid + boot id）清理残留 |

## 5. 安全边界

- 所有文件路径经 `assertWithinRoots()` 校验，禁止 `..` 穿越。
- 外部命令一律 `spawn(cmd, args[])`，**永不** `shell: true`。
- WSL 调用固定 `wsl.exe -d <distro> -- <cmd> <args>`，distro 白名单来自探测结果。
- 端口仅绑定 `127.0.0.1`，WS 校验一次性 token（启动时注入前端）。
