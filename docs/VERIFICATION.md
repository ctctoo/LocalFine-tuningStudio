# 验证报告 (VERIFICATION)

> 原则：**实测通过 / 代码完成但未实测 / 未开始** 三类严格区分。任何未执行的验证不得记为通过。

- 验证日期：2026-12-08
- 验证机器：Windows 11 专业工作站版 build 26300，RTX 4070 Laptop 8188 MiB / 驱动 621.40
- Node v22.23.4，Python 3.12.10（`D:\Chan\DevEnv\python\python.exe`）

## 1. 构建与静态检查（实测通过）

| 检查 | 命令 | 结果 |
|---|---|---|
| 协议包构建 | `npm run build:protocol` | ✅ 通过 |
| Core 类型检查 | `tsc -p apps/host/tsconfig.json --noEmit` | ✅ 0 错误 |
| 前端类型检查 | `vue-tsc --noEmit -p apps/desktop/tsconfig.json` | ✅ 0 错误 |
| 前端构建 | `vite build` | ✅ 1631 modules，产物 ~128 kB gzip 48.7 kB |
| Core 构建 | `tsc` + `copy-assets` | ✅ 迁移 SQL 已复制到 dist |
| Python 语法 | `python -m compileall worker` | ✅ 通过 |
| 单元测试 | `vitest run` | ✅ 6 文件 / 54 用例全部通过 |

单元测试覆盖：路径越权（`..` 穿越、NUL、外部根）、WSL 路径双向映射与不可逆判定、`wsl -l -v` 解析、CUDA 版本新旧格式、迁移幂等与表存在性、环境名唯一约束、任务状态机跃迁、CSV(RFC4180) 解析、schema 识别与角色归一、7 类数据校验、模型目录识别（base/adapter/quantized/拒绝无 config）、参数量估算、确定性洗牌、导入→划分→版本落库全链路。

## 2. Phase 1 验收项（实测）

验收标准：*能够检测 Windows 和 WSL 环境，完成环境状态展示，并能从桌面应用启动对应 Python Worker。*

| 项 | 验证方式 | 结果 |
|---|---|---|
| Windows 系统探测 | `POST /api/probes/refresh` → `os` | ✅ `Microsoft Windows 11 专业工作站版` build 26300，非管理员 |
| GPU 探测 | 同上 → `gpu` | ✅ `RTX 4070 Laptop GPU` 8188 MiB，驱动 621.40，CUDA 13.5（解析自 `nvidia-smi` 的 `CUDA UMD Version`） |
| Python 枚举 | 同上 → `pythons` | ✅ 1 个真实解释器 3.12.10（来源 `path`）；已排除托管内置运行时 |
| uv 探测 | 同上 → `uv` | ✅ `not_installed`，并提示将降级 venv |
| PyTorch/CUDA | 同上 → `cuda`、`deps` | ✅ 如实报告 `torch` 未安装，能力矩阵判为 `conditional` |
| 磁盘 | 同上 → `disks` | ✅ `C:\ 73.4 GB 可用 / D:\ 413.5 GB 可用`（`fs.statfs`，非外部命令） |
| WSL 探测 | 同上 → `wsl` | ⚠️ `inaccessible`：`wsl.exe` 被本机 Program Blacklist 阻止（EPERM）。**已如实呈现，未伪造为可用** |
| WSL 能力矩阵 | `GET /api/runtimes` | ✅ 运行时不可用时 8 项能力全部降级为 `no` 并附原因（含 GPU 监控，不再误报"可用"） |
| 本机启动 Core | `node apps/host/dist/index.js` | ✅ `GET /api/health` → `{"ok":true,"schemaVersion":1}` |
| 单实例锁 | 同数据目录二次启动 | ✅ 拒绝启动并给出 pid 提示 |
| 真实创建 Python 环境 | `POST /api/environments {manager:"venv"}` | ✅ 目录生成，解释器实测 3.12.10，`sys.prefix` 指向该环境 |
| 环境完整性检查 | `POST /api/environments/:id/verify` | ✅ `healthy:true`；pip 25.0.1；torch/transformers/peft/accelerate/bitsandbytes/llama-factory 均为 `missing`（真实） |
| Worker 启动握手 | `POST /api/worker/start` | ✅ 真实 Python 3.12.10，`worker_ready` 含 `capabilities: [dataset, environment_check, engine:llama-factory:missing]` |
| Worker 心跳 | `POST /api/worker/ping` | ✅ `worker_pong` 回执（命令 id 匹配） |
| Worker 优雅退出 | `POST /api/worker/stop` | ✅ 先发 `shutdown`，超时才强杀进程树 |
| 前端渲染 | 无头 Edge 打开 4 个页面 | ✅ Dashboard/Environments/Training/Settings 均渲染真实数据，**控制台 0 错误** |
| WebSocket 实时 | 页面 `实时` 徽标 + 事件 | ✅ 连接成功，收到 `core_snapshot` |

截图证据：`.runtime-test/shot-dashboard.png`、`shot-environments.png`、`shot-training.png`、`shot-settings.png`（本地临时产物，未入库）。


## 2.5 Phase 2 验收项（实测）

验收标准：*能够导入本地模型与数据集，识别模型结构，并生成符合训练引擎要求的数据集。*

| 项 | 验证方式 | 结果 |
|---|---|---|
| 模型目录识别 | `POST /api/models/import` | ✅ 识别 `Qwen2ForCausalLM` / base / `bfloat16` / hidden 64 / layers 2 / vocab 256 |
| 参数量精确值 | 同上 | ✅ 从 `model.safetensors.index.json` 的 `total_size=82048` 得出 41024 参数，`paramsSource=index` |
| 权重分片 | 同上 | ✅ 正确列出 2 个 `.safetensors` 分片与索引文件 |
| tokenizer 完整性 | 同上 | ✅ 列出 `tokenizer_config.json`、`vocab.json` |
| 数据集：JSONL(alpaca) | `POST /api/datasets/import` | ✅ 40/40 样本，schema=alpaca，阻断 0 |
| 数据集：脏数据 | 同上 | ✅ 7 条中 4 条有效；阻断 3（缺字段 1 / 空回复 1 / 非法 JSON 1）+ 警告 2（重复 1 / 超长 1），均带样本索引 |
| 数据集：ShareGPT | 同上 | ✅ 13 条，识别出 1 个非法角色（index 12） |
| 数据集：CSV | 同上 | ✅ 5 条，正确解析引号与表头映射 |
| 数据集：JSON 数组 | 同上 | ✅ 5 条 |
| 划分（alpaca, 10%） | `POST /api/datasets/:id/split` | ✅ train 36 / val 4，生成 `train.jsonl`、`val.jsonl`、`dataset_info.json` |
| 划分（sharegpt, 20%） | 同上 | ✅ train 10 / val 3，输出保持 `human/gpt` 结构 |
| 格式转换 | 同上 | ✅ messages/sharegpt → sharegpt；alpaca 保持 alpaca |
| 版本与校验和 | `GET /api/datasets/:id/versions` | ✅ v1 记录 sha256 校验和与产物路径，重复切分递增版本 |
| 预览分页 | `GET /api/datasets/:id/preview` | ✅ 对话视图按 role 着色，offset/limit 生效 |
| 训练配置联动 | 前端训练页 | ✅ 模型/数据集下拉来自真实库；显存估算按参数量重算 |
| Token 统计 | `POST /api/datasets/:id/token-stats` | ⚠️ 返回 `unavailable`：`No module named 'transformers'`（如实降级，未用字符数冒充 token） |
| 前端渲染 | 无头 Edge（5 页） | ✅ 控制台 0 错误 |

**重要说明**：本机无法访问 huggingface.co（代理返回 502），因此模型验证使用的是
**真实文件格式的结构体**（`config.json` + 合法 safetensors 字节 + 索引 + vocab），
不是公开权重。识别逻辑读取的是真实字节与真实 `total_size`，但"在 7B 真实权重上导入"这一点**未验证**。

## 2.6 WSL 主路径改造（代码完成，真机验证被环境阻断）

### 已实现并单测覆盖

| 项 | 说明 | 验证 |
|---|---|---|
| Provider 介导的文件系统 | `exists/isDirEmpty/mkdirp/remove/readText/list` 全部经 runtime 执行 | ✅ 单测 + 类型收敛 |
| 禁止宿主 fs 判断 WSL 目录 | 环境创建/删除/校验不再用 `node:fs` | ✅ 代码审查 + 删除保护 |
| `wsl.exe` 参数构造 | `-d <distro> [--cd <linux-path>] -- <cmd> <args>`，永不 `shell:true` | ✅ 单测 3 例（含拒绝 Windows 路径作 `--cd`） |
| 发行版可用性 | WSL2 且非安装中即可用；**Stopped 不再判死**（wsl.exe 按需启动） | ✅ 单测 4 例 |
| runtime 内部探测 | 发行版内执行 python3 / pip / uv / torch+CUDA / llamafactory / nvidia-smi / `$HOME` | ⚠️ 代码完成，本机无法执行 |
| 环境落位 | `$HOME/.finetune-studio/environments/<name>`（ext4，避开 /mnt 的 9p 开销） | ⚠️ 同上 |
| 能力矩阵数据驱动 | 依据 runtime probe 真实结果，缺什么报什么 | ⚠️ 同上 |
| 启动状态收敛 | `creating/installing` 残留环境在 Core 启动时置为 `broken` | ✅ 实测 |

### 阻断原因与放行方式

`wsl.exe` 位于本机 **Security Center → Command Security → Program Blacklist**，
所有从自动化会话发起的调用均返回 EPERM。任选其一即可继续：

1. 把 `wsl.exe` 从该黑名单移除并重启应用 —— 应用会自动探测并显示「运行时内部探测」面板。
2. 在自己的终端运行 `scripts/wsl-probe.ps1`（会生成 `wsl-probe.json`），把结果贴回，
   据实修正边界情况。

**仍未验证的具体项**：发行版内 python3 实际版本、CUDA 透传、`--cd` 在旧版 WSL 的兼容性、
`$HOME` 解析、`/mnt` 盘符列表。

## 2.7 接入已有 WSL 环境（实测通过，静态检查路径）

`wsl.exe` 在本机会话仍被命令安全规则拒绝，但 Windows 可通过 UNC（`\\wsl.localhost\<distro>\...`）
只读访问发行版文件系统。据此实现了「静态检查」通路并实测：

| 步骤 | 命令 | 结果 |
|---|---|---|
| 接入 | `POST /api/environments/attach {distro:"Ubuntu", path:"/home/<user>/pytorch"}` | ✅ 自动识别 `.venv`，登记为 `manager=external` |
| Python | 同上返回 | ✅ 3.11（来自 `pyvenv.cfg`） |
| 依赖 | 同上 | ✅ torch 2.15.0 / CUDA **13.2** / transformers 5.26.0 / peft 0.22.0 / accelerate 1.16.0 / trl 1.19.0 / datasets 5.2.0 / uv 0.13.13 |
| 缺失项 | 同上 | ✅ bitsandbytes、llamafactory 均为 null（未安装） |
| 完整性检查 | `POST /api/environments/:id/verify` | ✅ `healthy=true`；`exec` 项标记 `skipped` 并注明"当前无法在运行时内执行命令" |

**诚实边界**：这是**文件系统静态检查**，证明了"包装了、版本对"，**没有**证明解释器可执行、
CUDA 可在运行时内真正调用。执行式校验需 `wsl.exe` 放行后由应用自身完成。

### 此路径暴露并修复的两个真实缺陷

1. `toFsPath` 用模板字符串拼 UNC 路径时 `\\` 只产生一个反斜杠 → 路径变成 `\wsl.localhost\...`，
   永远 `exists=false`。改为用 charCode 拼反斜杠，并补单测（断言以两个反斜杠开头）。
2. uv/venv 的 `bin/python` 是**链式符号链接**，9p 在宿主侧解析失败（`EISDIR`）；改按目录列举
   `bin/python*` 判定解释器存在性，不再 `stat` 符号链接。

## 2.8 Phase 3 端到端训练（实测通过，WSL + 真实 GPU）

前置：`wsl.exe` 已放行；训练环境为已接入的 `/home/<user>/pytorch/.venv`（Python 3.11.18 / torch 2.15.0+cu132）。

| 项 | 验证方式 | 结果 |
|---|---|---|
| WSL 发行版枚举 | `wsl.exe -l -v` | ✅ Ubuntu / WSL2 / Running / 默认（修复了 UTF-16LE 解码方向错误） |
| 发行版内 GPU | `nvidia-smi` in WSL | ✅ RTX 4070 Laptop 8188 MiB |
| torch CUDA | venv python | ✅ torch 2.15.0+cu132，`cuda.is_available()=true` |
| 环境执行式校验 | `POST /api/environments/:id/verify` | ✅ python 3.11.18 / torch 2.15.0 / torch.cuda 13.2 / transformers 5.26.0 / peft 0.22.0 / accelerate 1.16.0；bitsandbytes、llamafactory missing |
| 建任务 | `POST /api/tasks` | ✅ CREATED，路径按 runtime 映射（`/mnt/d/...`） |
| 启动训练 | `POST /api/tasks/:id/start` | ✅ 自动拉起 WSL 内 Worker（venv python）→ RUNNING |
| 实时指标 | DB `training_metrics` | ✅ 54 个指标点，loss 6.2756 → 6.1417（最低 6.1142） |
| 检查点 | `checkpoints` 表 + 磁盘 | ✅ 5 个（10/20/30/40/50），含 `adapter_config.json` 与 `adapter_model.safetensors` |
| 产物 | `output/adapter/` | ✅ adapter 30 704 B + tokenizer + README |
| 停止 | `POST /api/tasks/:id/stop` | ✅ 运行中 → CANCELLED（优雅 terminate，超时才 kill 树） |
| **从检查点恢复** | stop → resume | ✅ 日志出现 `{"stage":"resume","from":".../checkpoint-52"}`，加载已训练权重后继续到 54 步并 COMPLETED |
| 训练页启动 | UI「创建并启动训练」 | ✅ 调用 create+start，跳转任务页 |
| 训练监控页 | `/tasks` | ✅ 损失曲线（SVG）、步数、检查点列表、日志尾部，全部来自真实事件 |

**训练脚本本身的关键修复**（都是实测撞出来的）：
1. `TrainingArguments(warmup_ratio=…)` → transformers 5.x 已移除该参数 → 改为按函数签名过滤参数。
2. 首次前向卡死 >80s → 根因是 transformers 5.x 尝试从 HF 拉取 `kernels-community/rotary`；
   设 `HF_HUB_OFFLINE=1` + `model.set_use_kernels(False)` 后恢复正常（54 步 3.8s）。
3. `DataCollatorForLanguageModeling` 在 5.x 下 pad 行为变化 → 自己定长 pad + `labels=-100` + 自定义 collator。
4. 检查点重复入库 → 加 `UNIQUE(task_id, path)` + `INSERT OR IGNORE`。
5. 恢复时取到"写了一半"的最新检查点 → 改为取最新的 `resumable=1` 记录。

## 2.9 Phase 4 实测（eval loss / 实验记录 / Adapter 导出）

| 项 | 验证方式 | 结果 |
|---|---|---|
| eval loss 计算 | 训练脚本每 `eval_steps=4` 在 val.jsonl（4 条）上 `no_grad` 前向 | ✅ 5 个点：6.2650 → 6.2311，单调下降 |
| eval loss 落库 | `GET /api/tasks/:id` | ✅ 18 个 train 点 + 5 个 eval 点共存；同名 step 的 upsert 用 COALESCE 避免互相覆盖 |
| 双曲线 UI | `/tasks` 页 | ✅ train 实线 + eval 虚线图例，全部来自真实事件 |
| 实验归档 | `POST /api/tasks/:id/start` → COMPLETED | ✅ `experiment_records` 自动写入：final 6.2306 / best eval 6.231124 / 完整配置 / 环境快照 / 数据集校验和 |
| 实验 API 与对比 | `GET /api/experiments`、`/experiments` 页 | ✅ 5 条记录，勾选两条后对比 13 项参数与结果 |
| Adapter 导出 | `POST /api/tasks/:id/export` | ✅ 5 个文件（adapter_model.safetensors 30 KB + config + tokenizer）复制到 exports/，manifest 带 sha256 |

新增缺陷与修复（均为实测发现）：
1. `peft_trainer.parse_metrics` 白名单漏 `eval_loss` → 补齐。
2. `runner.py` 组装 `training_progress` 时未透传 `eval_loss` → 补齐。
3. `training_metrics` 的 `ON CONFLICT DO UPDATE` 不更新 `eval_loss`，同 step 的 train/eval 事件互相覆盖 → 改为 COALESCE 保留两侧值。
4. 导出响应读取检查写错层级（`out.files` 应为 `out.data.files`）→ 测试脚本修正，API 本身正常。

## 2.10 批量评估接入 API 与前端（实测通过，WSL + 真实 GPU）

前置：`.runtime-test` 数据目录（Phase 3/4 实测留存），已完成任务 `tsk_…YEM6E50D`（tiny-llm + LoRA adapter），
环境 `wsl-pytorch`（/home/<user>/pytorch/.venv，torch 2.15.0+cu132）。Core 以 `FT_DATA_DIR=./.runtime-test FT_HOST_PORT=7417` 启动。

| 项 | 验证方式 | 结果 |
|---|---|---|
| 迁移 004 | `GET /api/health` | ✅ schemaVersion=4，`evaluations` 表创建 |
| 任务派生评估 | `POST /api/evaluations {taskId}` | ✅ 自动取任务的模型/环境/adapter/val.jsonl，路径映射为 /mnt/d/…，RUNNING |
| base vs adapter 结果 | `GET /api/evaluations/:id` | ✅ base full 6.28104 / adapter 6.23123（与训练 eval loss 6.2311 一致）；4 样本逐条 loss；cuda=true |
| 生成对比 | 同上 results.generations | ✅ base/adapter 各 2 条贪心续写（tiny 模型输出乱码属预期，非伪造） |
| 自定义模式（仅基座） | `POST /api/evaluations {modelId,environmentId,datasetId}` | ✅ COMPLETED，base full 6.28104 与任务模式可复现一致 |
| 并发保护 | 训练/评估运行中再次发起 | ✅ 代码拒绝（FT-E2001）；Worker 侧 `start_eval` 亦拒绝与训练并行 |
| UI 渲染 | 内置浏览器打开 `/#/evaluations` | ✅ 侧边栏「评估」、创建表单、记录列表、对比表、生成对比、逐样本表、日志尾部全部真实数据；控制台 0 错误 |
| UI 黄金路径 | 页面点击「开始评估」 | ✅ toast「评估已启动」→ 运行中（按钮禁用+原因）→ 3s 轮询 → 已完成，对比表 base 6.2810 / adapter 6.2312 |
| 崩溃恢复 | Core 重启时 RUNNING/CREATED 评估 | ✅ 代码收敛为 INTERRUPTED（与训练同纪律） |

**未实测**：`POST /api/evaluations/:id/stop`（tiny 模型全程约 4s，来不及在运行中停止；
停止命令链路与状态机有代码覆盖与单测，真机停止待较大模型上补测）。

新增单测 2 例（评估仓储：创建→运行→结果→完成；失败错误码与 byState），全套 68 例通过。

## 2.11 运行模型（Playground）实测通过，WSL + 真实 GPU

前置同上（`FT_DATA_DIR=./.runtime-test FT_HOST_PORT=7417`），模型：`Qwen3.5-0.8B`（真实权重，chat_template 存在）、
`tiny-llm`（无 chat_template，验证 alpaca 回落）、`qwen-0.6b-text + qwen-wsl-adapter`（基座 + Adapter）。

设计要点：**常驻进程 + stdin 命令流**。模型只加载一次，之后每次提问投递 `generate` 命令；
`stop` 通过 `StoppingCriteria` 中断而不是杀进程（杀了就得重新等几十秒加载）。

| 项 | 验证方式 | 结果 |
|---|---|---|
| 常驻加载 | `POST /api/runners` → 轮询 | ✅ LOADING → READY；0.8B 加载 5.6s，tiny 4.0–7.7s（首次含 CUDA 初始化） |
| 真流式 | WS `runner_delta` | ✅ 单轮 42 帧、143 字符；0.8B 约 14–20 tok/s；帧按 40ms 合并后推送 |
| 多轮上下文 | 连续两轮提问 | ✅ 第二轮带完整历史（messages=4）；「再说短一点」回答确实变短 |
| 中文链路 | system + prompt 全中文 | ✅ Node → wsl.exe → Python 无乱码（`lastPrompt` 回显与输入一致） |
| **中断生成** | 生成中点「停止」 | ✅ `stopped=true`，内容截断在 22 tok；状态回到 READY，模型未卸载，可直接继续问 |
| 停止的边界 | 生成已结束时下发 stop | ✅ 返回 `reqId=null` 的空操作，不会误伤下一条消息 |
| 模板回落 | tiny（无 chat_template） | ✅ 自动用 alpaca（与训练模板一致）；0.8B 自动用 chat（`<|im_start|>…`） |
| 模板切换 | 参数行改 auto/chat/alpaca | ✅ PATCH 后下次生成即生效，`lastPrompt` 同步变化 |
| 基座 + Adapter | `modelId` + `adapterModelId` | ✅ `PeftModel.from_pretrained` 加载，`modelPath` 记录 `base + adapter` |
| 清空上下文 | `POST /api/runners/:id/reset` | ✅ messages 归零，模型不重载；下一轮 promptTokens 只含本轮 |
| 卸载 | `DELETE /api/runners/:id` | ✅ 先下发 exit 等收尾，3s 未退再 killTree；状态 CLOSED，历史保留 |
| 崩溃/重启语义 | Core 重启后 `GET /api/runners` | ✅ 历史会话恢复为 CLOSED（进程已不存在，不伪装可继续对话） |
| 事件总线卫生 | 长对话后检查补发缓冲 | ✅ `runner_delta` 走 `emitEphemeral`，不进环形缓冲，不会把训练进度挤出补发窗口 |
| UI 黄金路径 | 内置浏览器 `/#/runner` | ✅ 选模型 → 加载到显存 → 就绪 → 输入 → 流式回答 → 点停止 → 「已中断」标记；控制台 0 错误 |
| 单测 | `npm test` | ✅ 126 例全过（新增 7 例：参数夹取、历史构造、协议行解析含噪声与数组） |

**本轮修掉的真实缺陷**

1. 测试初期误判「停止无效」：`wsl.exe` 会在进程启动前预缓冲 stdin，导致连同 `stop` 一起提前到达。
   改用驱动脚本按 delta 计数下发 stop 后，才验证到真实中断（认识错误本身就是验证的一部分）。
2. 协议行解析把 JSON 数组当事件对象（`typeof [] === 'object'`）→ 显式排除数组，补单测。
3. Python 侧 `exit` 与循环结束各发一次 `bye` → 去重；退出前先 `shutdown()` 让当前生成收尾。
4. `for line in sys.stdin` 的 read-ahead 会拖延 stop → 改 `readline()` 逐行读取。
5. 用户气泡 `bg-accent/12` 在浅色主题下几乎没有对比度 → 改 `bg-accent/15` + 边框。
6. 参数行加入模板下拉后「模板」被挤成竖排 → 标签 `whitespace-nowrap` + 固定宽度。
7. 流式期间 transformers 的进度条会写 stdout → 协议行独占原始 stdout，库输出全部重定向 stderr。

**已知取舍**：回答按纯文本渲染（不解析 Markdown），避免引入渲染依赖与注入面；
`maxContext` 会被模型 `max_position_embeddings` 夹住并如实回显（tiny 显示 256 而非 4096）。

## 2.12 架构「可训练性」判定修正（人工实测反馈触发）

**问题**：导入 `Qwen3.5-0.8B` 后模型页显示
「【不可训练】架构 Qwen3_5ForConditionalGeneration 不是 CausalLM…」，
但该模型实际能训练。判定用的是架构名正则（`ForConditionalGeneration$` → 阻断），
把「统一多模态配置」一概否定了。

**实测证据**（WSL + 4090，transformers 5.26.0）：

| 检查 | 结果 |
|---|---|
| `AutoModelForCausalLM.from_pretrained` | ✅ 返回 `Qwen3_5ForCausalLM`，752.4M 参数（无视觉塔） |
| 纯文本 forward | ✅ loss 3.97（10 token prompt，不传 pixel_values） |
| LoRA 注入 | ✅ 24 个模块 / 540,672 可训练参数（0.072%） |
| backward | ✅ 24 个 LoRA 参数拿到非零梯度；梯度检查点可启用 |
| **真实训练** | ✅ 22 步 / 76s，loss 4.5232 → 4.0202，产出 1 个 checkpoint |

**修法（两层，不做字符串猜测）**：

1. **静态只做初筛**：`*ForConditionalGeneration` 且带 `text_config` 时不再阻断，改为【注意】
   「多模态统一配置：若 CausalLM 支持该结构则只取文本塔，训练只更新文本部分；能否加载以探测为准」。
   `*ForVision2Seq` / `*ForImageTextToText` / `*ForSeq2SeqLM` / `*ForSpeechSeq2Seq` 以及无 `text_config` 的
   条件生成结构仍然阻断。
2. **训练启动前用 transformers 自己回答**：`worker/tools/probe_arch.py` 只读 config（几百毫秒，不加载权重），
   查 `AutoModelForCausalLM._model_mapping` 得到映射类。`supported=false` → 抛 `FT-E4003`，
   任务落 FAILED 并给出真实原因；探测本身没结论时**不阻断**（记录警告），不把工具故障当模型缺陷。

**反向验证**：造一个真实形状的 `LlavaForConditionalGeneration` 目录（有 `text_config` + `vision_config`），
它与 Qwen3.5 的 config 形状几乎一样、静态规则无法区分：

| 项 | 结果 |
|---|---|
| 导入 | ✅ kind=base，只有【注意】，不误杀 |
| 探测 | ✅ `supported=false`，`KeyError: LlavaConfig` |
| 启动训练 | ✅ 拒绝：`FT-E4003 LlavaConfig 无法用 AutoModelForCausalLM 加载`，任务 FAILED |

**模型页新增入口**：`POST /api/models/:id/probe-trainable` + 详情区「验证能否训练」按钮，
不用先建任务就能拿到结论（`AutoModelForCausalLM → Qwen3_5ForCausalLM（transformers 5.26.0）`）。

**遗留**：旧导入记录里的 warnings 是导入时写库的，规则更新后需要点一次「刷新」（reimport）才会重算。

**教训**：用字符串正则替代事实判断，比不做判断更糟 —— 它会让能用的东西不可用，还带着确定的语气。

## 2.13 离线环境下的 hub kernels 报错（人工实测反馈触发）

**报错**（训练 Qwen3.5 时）：

```
ValueError: Version 3 of 'kernels-community/fla' is not available in the local cache
and Hugging Face Hub is in offline mode.
```

栈顶在 `transformers/modeling_utils.py:3921 set_use_kernels(...)` → `kernelize` → `resolve_kernel_version`。

**根因**：transformers 5.x 的 `from_pretrained` 默认 `use_kernels=None → True`，
在**加载过程中**就调用 `kernelize(model)`，为 `use_kernel_forward_from_hub` 标记过的层（Qwen3.5 的
`Qwen3_5GatedDeltaNet` 走 `kernels-community/fla`）解析并下载预编译 kernel。
我们的代码是**加载之后**才 `model.set_use_kernels(False)` —— 此时已经在 `from_pretrained` 内部失败了。

**修法**：在 worker 入口设置 `USE_HUB_KERNELS=0`（transformers 自己的开关，
`_kernels_enabled()` 读这个变量，默认 `YES`），使 `from_pretrained` 直接走 `use_kernels=False` 分支，
不进入 kernelize。覆盖 5 个入口：`run_runner` / `compare_runner` / `merge_runner` / `trainer_peft` / `batch_eval`。
事后的 `set_use_kernels(False)` 保留为兜底（外部直接调用模块时仍生效）。

**影响面**：所有需要 hub kernel 的架构，不只是 fla —— 之前 tiny / Qwen2.5 没触发是因为它们不依赖远端 kernel。

**验证**（WSL + 4090，Qwen3.5-0.8B）：

| 项 | 结果 |
|---|---|
| `USE_HUB_KERNELS=0` 下加载 | ✅ `use_kernels=False`，1.5s（对照默认 3.0s，kernelize 本身也有开销） |
| 训练 | ✅ 22 步 / 68s，loss 4.5232 → 4.0097（与修复前一致，无副作用） |
| 运行模型 | ✅ 加载→流式 26 帧→多轮→中断 stopped=true→卸载，全通过 |

**说明**：本机因曾经成功解析过 fla 的版本元数据（缓存命中），无法 1:1 复现该 ValueError；
但 `use_kernels=False` 从分支入口就绕过了 kernelize，是结构性规避，不依赖缓存状态。

## 2.14 Adapter 合并被架构名挡住 + 参数量来源修正（人工实测反馈触发）

**现象**：用户点「合并」后任务立刻失败：
「基座架构 Qwen3_5ForConditionalGeneration 不是 CausalLM，无法用当前引擎合并」。
用户因此认为「没有把 adapter 合并成一个模型的功能」——功能存在，但被同一类字符串规则拦了。

**根因**：`merge_runner.py` 用 `arch.endswith("ForCausalLM")` 做硬门槛，与 2.12 修的
导入判定是同一个错误：用架构名代替「加载结果」下结论。

**修法**：

1. 门槛只拦**确定不可能**的结构：`Vision2Seq` / `ImageTextToText` / `Seq2SeqLM` /
   `SpeechSeq2Seq`，以及**没有** `text_config` 的条件生成结构。带 `text_config` 的统一多模态配置放行，
   由真实加载结果回答。
2. 合并完成后把 `config.architectures` 改写成实际类名（如 `Qwen3_5ForCausalLM`），
   产物不再伪装成多模态模型——否则重新导入时又会触发 2.12 的提示，看起来像"合并没成功"。
3. 加载与自检改用 5.x 的 `dtype=`（失败回退 `torch_dtype=`），与 trainer 保持一致。

**实测**（WSL + 4090，基座 Qwen3.5-0.8B + 训练产出的 adapter）：

| 项 | 结果 |
|---|---|
| 合并 | ✅ COMPLETED，44.5s（`arch_normalized` → `saved` → `verified`） |
| 产物 config | ✅ `architectures: ["Qwen3_5ForCausalLM"]`，`vision_config` / `text_config` 均不再写出 |
| 自检 | ✅ `verified: true`，6 个文件 |
| 自动入库 | ✅ `resultModelId` 指向新模型（kind=merged） |
| **独立加载对话** | ✅ 运行模型加载 22.5s → READY(cuda) → 回答「您好！我是您的简洁助手…」，14 tok / 7.3 tok/s |

**顺带修正**：合并产物的参数量原先显示 619M（按 config 推算，因为文本塔的 config 已无视觉字段），
而 manifest 里记录的是 `merge_and_unload` 后实测的 752,393,024。现在 `inspect` 优先采用 manifest：
`paramsSource: 'manifest'`（前端显示「合并清单」）。实测导入后为 752,393,024 / manifest，且无任何警告。

**遗留**：host 侧的 inspect 改动需要重启 Core 才生效；worker 侧（合并本身）因为是每次新起子进程，改完即生效。

## 3. 代码完成但**未实测**的项

| 项 | 原因 | 风险与替代方案 |
|---|---|---|
| 4bit（QLoRA）真实训练 | 环境内未安装 bitsandbytes；bnb 0.50.2 与 torch 2.15+cu132 的 kernel 兼容性未知 | 量化配置、`prepare_model_for_kbit_training`、`enable_input_require_grads` 已实现并有单测；UI 在缺依赖时禁用并给出安装入口，不伪造「已量化」 |
| 7B 级模型全链路 | 本机仅有 0.8B 与 tiny 实测；显存 8GB | 合并按 CPU 进行（7B 约需 14GB 内存），路径与自检逻辑与 0.6B 相同；风险集中在耗时而非正确性 |
| 评估/对比的 stop | tiny 模型 4s 跑完，来不及中断 | 运行模型的 stop 已在 0.8B 上真机验证（同一条 stdin + StoppingCriteria 链路）；评估侧待大模型补测 |
| Tauri 2 桌面壳编译与打包 | 本机无 Rust/Cargo 与 MSVC Build Tools，安装动作被安全策略拦截 | 壳只含窗口逻辑，业务在独立 Core 进程；工具链就绪后 `npm run tauri build` 即可产出安装包。当前以 Core 托管前端等效运行 |
| uv 创建环境 | 未安装 uv（`uv` 探测为 not_installed） | 自动降级 `python -m venv`，已实测可用 |

> 早期版本此表里的「WSL 被策略禁止」「未装 torch」「HF 不可达」「无真实权重」均已随环境放行/安装而失效，
> 对应能力已在 2.6–2.10 与本次 2.11 中实测通过，故从表中移除。

## 4. 未开始（Phase 5）

Unsloth、TRL/DPO、GGUF 导出、多卡、远程 Linux 运行时、OpenAI 兼容的本地推理服务端点。

未实现的功能在 UI 中保持禁用或标注状态，不提供可点击的假按钮。

## 5. 复现步骤

```bash
npm install
npm run build
FT_DATA_DIR=./.runtime-test FT_HOST_PORT=7417 node apps/host/dist/index.js

# 另开终端
curl http://127.0.0.1:7417/api/probes/report
curl -X POST http://127.0.0.1:7417/api/environments -H "content-type: application/json" -d '{"runtimeId":"rt_win","name":"smoke-venv","manager":"venv"}'
curl -X POST http://127.0.0.1:7417/api/worker/start -H "content-type: application/json" -d '{}'
curl -X POST http://127.0.0.1:7417/api/worker/ping
```

## 6. 本轮修复的实际缺陷（记录以证明验证有效）

1. `execFile` 内 `timer` 在 `spawn` 异常分支被提前访问（TDZ），导致探测整体报 `Cannot access 'timer' before initialization` → 改为可空变量。
2. CUDA 版本正则仅识别 `CUDA Version:`，漏掉 60x+ 驱动的 `CUDA UMD Version:` → 已兼容两种格式（有单测）。
3. WSL 探测把 `spawnError(EPERM)` 归入 `probe_failed`，掩盖真实原因 → 改为 `inaccessible` 并附错误码。
4. 初始化脚本曾因 `$LASTEXITCODE` 残留把 WSL 误报为 `OK` → 改为显式捕获异常并区分 `BLOCKED`。
5. 环境表「依赖」列撑高行、「操作」列按钮竖排 → 改为依赖汇总 + 不换行操作区。
6. 校验器对"缺字段"样本又计一次"空内容"，导致同一问题重复阻断 → 缺字段后直接 `continue`。
7. 训练页"模型规模"下拉在参数量不在预设档位时显示空白 → 动态补一个"当前模型"选项。
8. 环境管理用宿主 `fs` 判断 WSL 目录（架构性错误）→ 抽象 `RuntimeFs`，全部经 Provider 执行。
9. WSL 把 `Stopped` 发行版判为不可用（实际会自动启动）→ 改为仅凭版本与安装状态判定。
10. 不可用运行时上仍显示「GPU 监控 支持」→ 纳入 `usable` 条件。
11. 安装被中断后环境永久停在「安装中」→ Core 启动时收敛为 `broken`。
