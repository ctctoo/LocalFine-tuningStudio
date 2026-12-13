# 微调训练工作流（实机验证版）

> 适用范围：FineTune Studio v0.1，Phase 1–3。
> 本文所有命令与数值均来自 2026-12-08 的实机验证（WSL2 Ubuntu / RTX 4070 Laptop 8188 MiB）。
> 引擎：transformers + PEFT LoRA；**不是** LLaMA-Factory（理由见 `ARCHITECTURE.md` ADR-007）。

## 0. 一句话流程

```
环境准备 → 接入已有 WSL 环境 → 导入模型 → 导入并校验数据集
→ 生成 train/val 文件 → 配置 LoRA 参数 → 创建并启动任务
→ 看实时曲线/检查点 → 停止/恢复 → 取 adapter 产物
```

## 1. 前置条件

| 项 | 要求 | 本机实测 |
|---|---|---|
| OS | Windows 11 + WSL2 | Windows 11 build 26300 |
| 发行版 | WSL2（Stopped 也可以，`wsl.exe` 会自动拉起） | `Ubuntu` / Running / 默认 |
| 训练环境 | 发行版内含 torch + CUDA 的 Python venv | Python 3.11.18 / torch 2.15.0+cu132 / CUDA 13.2 |
| GPU | NVIDIA，WSL 内 `nvidia-smi` 可见 | RTX 4070 Laptop 8188 MiB / 驱动 621.40 |
| 宿主 | Node ≥ 22.13（Core 用内置 `node:sqlite`） | v22.23.4 |

训练必需依赖：`torch(cu12x)`、`transformers`、`peft`、`accelerate`、`datasets`。

QLoRA 额外需要 `bitsandbytes`——**本机未安装，因此 QLoRA 当前不可用**，UI 会显示"有条件"。

### 快速自检

```powershell
# 发行版列表（UTF-16LE 输出，应用内已正确解码）
wsl -l -v

# 发行版内 GPU 与 torch
wsl -d Ubuntu -- nvidia-smi -L
wsl -d Ubuntu -- /home/<user>/<venv>/bin/python -c "import torch; print(torch.__version__, torch.cuda.is_available())"

# 应用自检（生成 wsl-probe.json）
powershell -ExecutionPolicy Bypass -File scripts\wsl-probe.ps1
```

## 2. 启动应用

```bash
npm install
npm run build
npm start          # Core 同时托管前端，打开 http://127.0.0.1:7317
```

开发模式：`npm run dev`（Core 7317 + Vite 5173）。

Core 只绑定 `127.0.0.1`。首次启动会执行真实探测（OS / GPU / Python / uv / CUDA / 磁盘 / WSL），
并在各运行时内部做工具链探测；能力矩阵由探测结果计算，UI 不会把不支持的参数伪装成可用。

## 3. 接入已有训练环境

**不要新建环境**：已有 venv 里的依赖往往已经调好，新建既慢又可能冲突。用「接入已有环境」。

路径格式：
- WSL：`/home/<user>/pytorch`（可指向项目目录，会自动识别其中的 `.venv`）
- Windows：`D:\envs\train`

WSL 环境必须填写发行版名（如 `Ubuntu`）。接入过程：

1. 运行时按 `rt_wsl:<发行版>` 注册（即使 `wsl.exe` 当时不可用，也可由用户显式指定）
2. 识别 `.venv` / `pyvenv.cfg`，定位解释器（uv 的 `bin/python` 是符号链接，按目录列举判定）
3. 从 `site-packages/*.dist-info` 读取真实版本，从 `torch/version.py` 读 CUDA 版本
4. 落库为 `manager=external`，随后执行校验

API：

```bash
curl -X POST http://127.0.0.1:7317/api/environments/attach \
  -H "content-type: application/json" \
  -d '{"distro":"Ubuntu","path":"/home/<user>/pytorch","name":"wsl-pytorch"}'
```

校验结果示例（本机实测）：

| 检查 | 结果 |
|---|---|
| python | 3.11.18 |
| torch | 2.15.0 |
| torch.cuda | 13.2 |
| transformers / peft / accelerate | 5.26.0 / 0.22.0 / 1.16.0 |
| bitsandbytes / llamafactory | missing（未安装） |

> 若 `wsl.exe` 被安全策略拦截，`verify` 会回退到**文件系统静态检查**并明确标记
> `exec = skipped`。静态检查能证明版本正确，**不能**证明解释器可执行。

## 4. 导入模型

需要一个 Hugging Face 格式的目录：`config.json` + 权重文件（`.safetensors`）+ tokenizer 文件。

```
POST /api/models/import  {"path":"D:\\models\\Qwen2.5-7B-Instruct","name":"qwen"}
```

**WSL 内的模型**：路径填 Linux 视角（如 `/home/<user>/models/Qwen2.5-7B`），并带 `distro`：

```
POST /api/models/import  {"path":"/home/<user>/models/Qwen2.5-7B","distro":"Ubuntu","name":"qwen-wsl"}
```

系统通过 `\\wsl.localhost\<distro>\...` 只读映射解析文件，数据库保存 Linux 路径，
训练时直接在该路径上执行。LoRA adapter 目录（只有 `adapter_config.json`、没有 `config.json`）同样可导入。

**魔搭（ModelScope）下载的目录**可以直接填仓库级路径，系统会自动下潜：

```
/home/<user>/pytorch/model/Qwen--Qwen3.5-0.8B          → 自动进入 snapshots/master
~/.cache/modelscope/hub/models/Qwen/Qwen3.5-0.8B     → ~ 按运行时 $HOME 展开
```

导入路径的四条规则：

| 情形 | 行为 |
|---|---|
| 相对路径（`models/foo`） | **拒绝**并说明原因——否则会以 Core 工作目录为基准导错模型 |
| 目录下只有一个模型 | 自动进入，并在提示里写明进入了哪一层 |
| 目录下有多个模型 | **不擅自选择**，列出候选（路径 + 架构 + 能否训练），由你指定其一 |
| 同一路径重复导入 | 视为刷新元数据，保留已有名字，并提示"本次为刷新" |

导入时还会判定**能否训练**，不能训练的原因直接写进提示（以 `【不可训练】` 开头）：

- 架构不是 CausalLM（如 `Qwen3_5ForConditionalGeneration`）——当前引擎只加载 `AutoModelForCausalLM`
- 权重只有 GGUF 格式
- 缺 tokenizer 文件
- 多模态模型：会提示训练只覆盖文本部分

多模态模型的 `hidden_size` / `num_hidden_layers` 等位于 `config.json` 的 `text_config` 下，导入时会一并读取。

系统实际读取的内容：

- `config.json` → 架构、hidden_size、层数、vocab、dtype、量化配置
- `*.safetensors.index.json` 的 `total_size` → **精确**参数量（无索引时按结构估算并标注 `config-estimate`）
- `adapter_config.json` → 识别为 LoRA adapter 并读出 r / alpha / target_modules / 基座
- tokenizer 文件 → 完整性提示；**只有真 tokenizer 才能训练**

> 关键：`vocab.json` + `tokenizer_config.json` **不够**。训练必须能加载出可分词的对象，
> 通常需要 `tokenizer.json` 或 `tokenizer.model`。缺 tokenizer 会在训练启动时报导入失败。

没有公开权重时可用 `worker/tools/make_tiny_model.py` 生成"真 tokenizer + 真结构 + 随机权重"的
tiny 模型用于管线验证（本轮实测：vocab 512 / 158016 参数）。它只能证明管线通，不能证明训练效果。

## 5. 导入并校验数据集

支持 JSONL（逐行流式）、JSON（数组 / `{data:[...]}`）、CSV（RFC4180）。

```
POST /api/datasets/import  {"path":"D:\\data\\instructions.jsonl"}
```

导入即全量校验，输出：

- 结构识别：alpaca / sharegpt / messages / custom（前 200 条投票）
- 7 类问题：非法 JSON、缺字段、空内容、非法角色、重复、超长、无法归一
- 每条都带**样本索引**；error 级阻断训练，warn 级仅提示
- 字符长度分布 p50 / p95 / max

预览：`GET /api/datasets/:id/preview?offset=0&limit=20`，对话视图按 role 着色，原始文本视图可切换。

## 6. 生成训练文件

```
POST /api/datasets/:id/split  {"ratio":0.1,"seed":42,"targetFormat":"auto"}
```

- 确定性洗牌（同 seed 同结果），alpaca 保持 alpaca，sharegpt/messages 输出 `human/gpt` 对话
- 产物写到 `datasets/<id>/vN/`：`train.jsonl`、`val.jsonl`、`dataset_info.json`
- `dataset_info.json` 是 LLaMA-Factory 格式的描述文件，便于后续接引擎
- 版本表记录 sha256 校验和、样本数、划分比例、处理操作链

**没有这一步就无法创建训练任务**——Core 会报"该数据集尚未生成训练文件"。

## 7. 创建并启动训练

UI：训练配置页选环境 / 模型 / 数据集，调参数，点「创建并启动训练」。

API 等价写法：

```bash
# 1) 创建
curl -X POST http://127.0.0.1:7317/api/tasks -H "content-type: application/json" -d '{
  "environmentId":"env_...", "modelId":"mdl_...", "datasetId":"ds_...",
  "method":"lora", "preset":"balanced",
  "base":{"epochs":3,"batchSize":2,"gradAccum":1,"learningRate":0.0005,
          "maxSeqLen":128,"warmupRatio":0,"weightDecay":0,"seed":42,
          "loggingSteps":1,"saveSteps":10,"saveTotalLimit":2,
          "dtype":"bfloat16","gradCheckpoint":false},
  "lora":{"rank":8,"alpha":16,"dropout":0.05,
          "targetModules":["q_proj","k_proj","v_proj","o_proj"]}
}'

# 2) 启动
curl -X POST http://127.0.0.1:7317/api/tasks/<taskId>/start
```

参数要点：

| 参数 | 建议 | 原因 |
|---|---|---|
| `maxSeqLen` | 从 512 起，够用就别加 | 激活显存随序列长度近似线性增长 |
| `batchSize` × `gradAccum` | 等效 batch，显存不够就减 batch、加 accum | 本机 8GB 是临界区 |
| `dtype` | `bfloat16` | 4070（Ada）支持，数值比 fp16 稳 |
| `saveSteps` | 10–20 | 太密会写盘多，太疏没得恢复 |
| `targetModules` | 必须匹配模型架构 | LoRA 注入时会真实校验，报错即不可用 |

预检查顺序：环境 ready → 模型路径可映射到运行时（WSL 需 `/mnt/...`）→ 数据集有版本文件 →
Worker 在训练环境内启动握手 → 引擎可用性探测。任一步失败都写明确错误码与原因。

## 8. 训练过程与监控

进程链：

```
Core ──wsl.exe -d Ubuntu -- <venv>/bin/python run_worker.py──► Worker
   Worker ──<venv>/bin/python trainer_peft.py train_config.json──► Trainer（GPU）
```

所有指标来自 Trainer 打印的 `[FT-METRIC] {json}`，经 Worker 转成统一事件，Core 落库并推给前端。

任务页显示：loss 曲线（SVG）、当前 step / 总 step、检查点列表、日志尾部。运行中每 3 秒自动刷新。

任务状态机：

```
CREATED → VALIDATING → QUEUED → RUNNING ⇄ CHECKPOINTING
                                  ├→ COMPLETED
                                  ├→ CANCELLED
                                  └→ FAILED / INTERRUPTED
```

停止与恢复：

```bash
curl -X POST http://127.0.0.1:7317/api/tasks/<id>/stop -H "content-type: application/json" -d '{"mode":"checkpoint"}'
curl -X POST http://127.0.0.1:7317/api/tasks/<id>/resume
```

- 停止：先 `terminate`（给引擎落盘机会），15 秒不退才强杀进程树
- 恢复：选**最新的 `resumable=1` 检查点**——最后保存的那个可能写了一半
- 恢复不是"接着进程跑"，而是重新加载 adapter 权重继续优化；引擎不支持热暂停，不把杀进程叫暂停

## 9. 产物

```
tasks/<taskId>/output/
├── train_config.json          本次完整配置（可复现）
├── adapter/
│   ├── adapter_model.safetensors   LoRA 权重（本机 tiny 训练为 30 KB）
│   ├── adapter_config.json
│   └── tokenizer.json / tokenizer_config.json
└── checkpoint-<step>/          每个检查点都带完整 adapter，可独立恢复
```

Adapter 与合并后的完整模型是两类对象，分别管理。**当前版本尚未实现合并与导出到 safetensors 完整模型**（Phase 4）。

## 9.4 自定义 Prompt 回答对比

训练后最直接的问题是"它到底变好了没有"。Loss 只能说明拟合程度，回答对比才能看出行为变化。

**入口**：模型页 → LoRA Adapter 行 → 「对比」，选基座、填 Prompt、开始。

**关键设计**：

| 项 | 说明 |
|---|---|
| 模板 | 默认 `auto`：tokenizer 有 `chat_template` 就用它。**用错模板会得到复读式垃圾输出**，与训练质量无关 |
| 基座默认值 | 取 adapter 记录的 `base_model`；不一致时界面直接告警，因为组合错了对比就没有意义 |
| 解码 | 温度 0 = 贪心，同样输入必然得到同样输出，便于复查 |
| 多 Prompt | 空行分隔，一次最多 8 个 |
| 指标 | 每个回答记录新 token 数与 tok/s，便于判断速度是否可接受 |

**结果**：左右两栏并排（基座 / 微调后），完整结果写入 `<dataDir>/comparisons/<id>/result.json`，日志在 `logs/compare-<id>.log`。

**实测**（qwen-0.6b-text + qwen-wsl-adapter，chat 模板，贪心解码）：

- 基座：正常中文回答，18.7 tok/s
- 微调后：明显退化为重复片段，18.1 tok/s

这个结果本身是有价值的：它说明该 adapter 在该基座上**没有变好**，继续调参之前应先确认训练数据与目标是否匹配。

## 9.5 Adapter 合并为完整模型

训练产出的是 LoRA adapter（几十 MB），必须配合基座使用。要得到可独立分发的模型，需要合并。

**入口**：模型页 → LoRA Adapter 行 → 「合并」，选择基座、运行环境与输出精度。

**规则**（都由引擎真实校验，不是界面提示）：

| 情况 | 行为 |
|---|---|
| 基座是 CausalLM | 允许合并 |
| 基座是多模态（如 `Qwen3_5ForConditionalGeneration`） | 直接拒绝，指出架构不是 CausalLM |
| adapter 与基座不匹配 | `merge_and_unload` 抛错 → 任务失败，错误写入日志 |
| 输出目录无权重 | 即使进程返回 0 也判定失败 |

**产物**：`<dataDir>/merges/<jobId>/output/` 内含 `config.json`、`model.safetensors`（基座 + LoRA 增量）、tokenizer、`merge_manifest.json`。

manifest 记录基座/adapter 路径、精度、参数量、每个文件的 sha256、以及**自检结果**——合并完成后会重新加载产物并做一次前向，`verified: true` 才代表文件真的可加载，而不只是"复制成功"。

产物随后自动进入模型库，类型显示为「合并模型」（判据是目录里的 `merge_manifest.json`）。

**默认在 CPU 上合并**：合并是权重加法，不需要 GPU，避免和训练抢显存。7B 模型 bf16 约需 14 GB 内存。

**耗时参考**（RTX 4070 机器，WSL）：
- 158K 参数 tiny 模型：约 9.5 秒
- 0.6B 模型：约 1–2 分钟（取决于磁盘写入）

## 10. 本机实测记录（可复现样例）

| 项 | 值 |
|---|---|
| 模型 | tiny-llm（vocab 512 / 158016 参数 / 真 BPE） |
| 数据集 | tutorial-alpaca.jsonl，40 条；划分 train 36 / val 4（seed 42） |
| 环境 | wsl-pytorch（Python 3.11.18 / torch 2.15.0+cu132） |
| 参数 | epochs 3 / batch 2 / accum 1 / lr 5e-4 / seq 128 / rank 8 / alpha 16 |
| 结果 | 54 步 / 3.8 秒 / loss **6.2756 → 6.1417**（最低 6.1142） |
| 检查点 | 10 / 20 / 30 / 40 / 50 |
| 恢复验证 | stop → resume，从 `checkpoint-52` 加载后继续至 54 步并 COMPLETED |

## 11. 故障速查

| 现象 | 真实原因 | 处理 |
|---|---|---|
| 发行版列表为空 | `wsl -l -v` 输出 UTF-16LE，解码方向判反 | 已修复并加单测 |
| 文件路径判定恒为不存在 | `wsl.exe` 吞掉 `sh -c` 的 `_` 占位参数 | 改用 `test -e` / `ls -A` 直接参数 |
| 首步卡死 >80s、GPU 满载 | transformers 5.x 首次前向去 HF 拉 `kernels-community/rotary` | `HF_HUB_OFFLINE=1` + `set_use_kernels(False)` |
| `warmup_ratio` TypeError | transformers 5.x 移除该参数 | 按函数签名过滤参数 |
| collator 报 tensor 长度不一致 | 5.x 的 `tokenizer.pad` 行为变化 | 定长 pad + `labels=-100` + 自定义 collator |
| 检查点重复显示 | 重复扫描重复入库 | UNIQUE(task_id,path) + INSERT OR IGNORE |
| 恢复没生效 | 取到了写了一半的最新检查点 | 取最新 `resumable=1` |
| QLoRA 不可用 | 缺 bitsandbytes | 装依赖后重验；不要假设 Windows wheel 存在 |
| 模型导入通过但训练启动失败 | tokenizer 文件不完整 | 补真 `tokenizer.json` 或 `tokenizer.model` |

## 12. 尚未实现

- QLoRA（缺 bitsandbytes，未实测）
- Adapter 合并为完整模型、自定义 Prompt 回答对比、测试集批量评估
- Tauri 桌面壳打包（需 Rust + MSVC，本机工具链缺失；当前以 Core 托管前端运行）
