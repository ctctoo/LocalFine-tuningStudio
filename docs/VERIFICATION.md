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
| 接入 | `POST /api/environments/attach {distro:"Ubuntu", path:"/home/chan/pytorch"}` | ✅ 自动识别 `.venv`，登记为 `manager=external` |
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

前置：`wsl.exe` 已放行；训练环境为已接入的 `/home/chan/pytorch/.venv`（Python 3.11.18 / torch 2.15.0+cu132）。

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

## 3. 代码完成但**未实测**的项

| 项 | 原因 | 风险与替代方案 |
|---|---|---|
| Tauri 2 桌面壳编译与打包 | 本机无 Rust/Cargo 与 MSVC Build Tools，且安装动作被安全策略拦截 | 壳只含窗口逻辑（约 40 行），业务不在壳内；工具链就绪后 `npm run tauri build` 即可产出 MSI/NSIS。当前以 Core 托管前端等效运行 |
| WSL Provider 真实执行 | `wsl.exe` 被 Program Blacklist 禁止（非应用缺陷） | 路径映射与输出解析已用单元测试覆盖；放行后需补一次真机联调（`wsl -d <distro> -- python3 --version`） |
| uv 安装路径探测 | 未安装 uv | 已实现 `PATH` + 常见目录双路发现；降级 venv 已验证 |
| 引擎适配器运行 | 未安装 torch / LLaMA-Factory | Adapter 仅做配置翻译/指标解析/检查点识别，未接进程执行（Phase 3） |
| 真实 HF 权重导入 | huggingface.co 不可达（502） | 解析逻辑用同格式结构体验证；网络恢复后应补一次真实 7B 目录导入 |
| Tokenizer 实际分词 | 解释器内无 transformers | 统计脚本已实现并接好，返回 `unavailable` 并给出原因；装上即可用 |

## 4. 未开始（Phase 3–5）

Adapter 合并为完整模型、模型回答对比与批量评估、Unsloth/TRL-DPO/GGUF/多卡/远程 Linux。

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
