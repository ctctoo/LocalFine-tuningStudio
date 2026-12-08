# FineTune Studio — 需求规格说明 (REQUIREMENTS)

> 状态：基线 v1.0 ｜ 本文为需求单一事实来源，后续文档与代码均以本文编号为准。

## 1. 定位

面向个人开发者与 AI 学习者的**本地** LLM 微调工作台。核心价值是消除"环境配置 / 数据准备 / 参数配置 / 训练观测"四段断层，把微调收敛为一个可视化工作流。

同时支持 **Windows 原生** 与 **WSL 2** 两种运行环境，且不假设二者依赖兼容。

## 2. 需求编号体系

编号格式 `FR-<模块>-<序号>`，用于文档与测试追溯。

### FR-ENV 系统环境管理

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-ENV-01 | 探测 Windows 版本、架构、内存、磁盘剩余空间 | P0 |
| FR-ENV-02 | 探测 WSL 2 状态与已安装发行版（含默认发行版、版本号） | P0 |
| FR-ENV-03 | 枚举可用 Python 解释器及版本 | P0 |
| FR-ENV-04 | 探测 uv 是否可用及版本 | P0 |
| FR-ENV-05 | 探测 PyTorch 版本、CUDA 可用性、编译 CUDA 版本 | P0 |
| FR-ENV-06 | 探测 NVIDIA GPU 型号、显存总量、驱动版本、当前占用 | P0 |
| FR-ENV-07 | 探测关键训练依赖（transformers / peft / bitsandbytes / accelerate / llama-factory） | P1 |
| FR-ENV-08 | 每项探测必须给出真实状态，禁止静态伪造；状态集合见 §2.4 | P0 |
| FR-ENV-09 | 创建/删除 Python 环境，优先 uv，缺失时降级 venv+pip | P0 |
| FR-ENV-10 | 环境详情、依赖锁定、完整性检测、修复 | P1 |
| FR-ENV-11 | 环境模板复用，复用时必须做依赖兼容性检查，禁止破坏其他在用项目 | P1 |
| FR-ENV-12 | Windows / WSL 路径分别处理，禁止直接把 Windows 路径当 Linux 路径 | P0 |
| FR-ENV-13 | 执行外部命令必须参数化传递，禁止拼接 shell 字符串；带超时与退出码检查 | P0 |

### §2.4 探测状态枚举

`not_installed | installed | incompatible | probe_failed | inaccessible | installing`

`probe_failed` 与 `not_installed` 必须区分：命令不存在 ≠ 命令执行失败。

### FR-MOD 模型管理

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-MOD-01 | 从本地目录导入 Hugging Face 格式模型 | P0 |
| FR-MOD-02 | 解析 config.json / tokenizer_config.json / safetensors 分片，识别架构、参数量、类型 | P0 |
| FR-MOD-03 | 模型分类：base / lora_adapter / merged / quantized / unverified | P0 |
| FR-MOD-04 | 在线下载（HF）：进度、断点续传、缓存目录 | P2（不得成为训练前置条件） |

### FR-DATA 数据集管理

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-DATA-01 | 导入 JSONL / JSON / CSV | P0 |
| FR-DATA-02 | 格式自动识别 + 字段映射 + 预览（表格 / 对话气泡） | P0 |
| FR-DATA-03 | 校验：缺字段、空内容、非法 JSON、异常角色、重复、超长、不可解析样本 | P0 |
| FR-DATA-04 | 清洗：编辑、删除、过滤、去重、格式转换（Alpaca / ShareGPT / Messages） | P1 |
| FR-DATA-05 | 训练/验证划分，记录版本、样本数、处理记录、校验和 | P0 |
| FR-DATA-06 | 基于目标模型 tokenizer 统计 token 长度分布与总量，超长提示 | P1 |

### FR-TRAIN 训练

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-TRAIN-01 | LoRA / QLoRA 配置界面；不支持的参数不得伪装为可用 | P0 |
| FR-TRAIN-02 | 基础参数、LoRA 参数、QLoRA 参数分组；高级参数折叠 | P0 |
| FR-TRAIN-03 | 参数预设：低显存 / 均衡 / 性能优先 / 自定义 | P1 |
| FR-TRAIN-04 | 显存估算：标注为近似值，给出风险等级与调整建议 | P1 |
| FR-TRAIN-05 | 任务状态机（§2.5），区分暂停/停止/恢复 | P0 |
| FR-TRAIN-06 | 暂停 = 安全检查点；引擎不支持热暂停时保存检查点后终止并在恢复时重载，禁止把杀进程称为暂停 | P0 |
| FR-TRAIN-07 | 实时指标：loss、eval loss、lr、epoch、step、speed、GPU util、GPU mem | P0 |
| FR-TRAIN-08 | 训练日志持久化，前端刷新不丢失；不把全量日志放前端内存 | P0 |
| FR-TRAIN-09 | 检查点检测与断点恢复 | P0 |
| FR-TRAIN-10 | 训练引擎通过统一 Adapter 接入，首版落地 LLaMA-Factory | P0 |

### §2.5 任务状态机

```
CREATED → VALIDATING → QUEUED → RUNNING ⇄ CHECKPOINTING
                                  ├→ COMPLETED
                                  ├→ FAILED
                                  └→ CANCELLED
```

### FR-EVAL 评估与导出

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-EVAL-01 | 自定义 Prompt 测试，基础模型 vs 微调模型回答对比 | P1 |
| FR-EVAL-02 | 导出 LoRA Adapter；Adapter 与合并模型独立管理 | P0 |
| FR-EVAL-03 | Adapter 合并、safetensors 导出、完整性检查 | P1 |

## 3. 非功能需求

- **NFR-01 稳定性**：训练进程异常退出须被识别；不允许子进程残留；应用退出时对运行中任务有明确策略；单任务异常不得影响其他项目。
- **NFR-02 安全**：路径校验与越权防护；命令参数化；不执行未经验证的远程代码；模型/训练目录访问边界清晰。
- **NFR-03 性能**：大规模数据集虚拟滚动；日志分页读取；指标聚合；GPU 监控不得高频执行高开销命令；大文件操作不阻塞 UI。
- **NFR-04 可维护**：Provider 隔离 OS 差异；Adapter 隔离框架差异；前后端数据结构显式；核心模块可独立测试；配置与参数版本化。

## 4. 阶段与验收

见 `DEVELOPMENT_PLAN.md`。MVP 最终验收（需求 §九）核心原则不变：**必须打通真实模型 / 真实数据集 / 真实 GPU 的完整闭环**，不接受模拟日志与前端原型。

## 5. 明确不做（MVP）

云端 SaaS、账号体系、在线协作、分布式集群、自建推理服务、AI 生成训练代码、自研 CUDA 算子、自研训练框架、非 NVIDIA GPU 全面支持、首版全架构覆盖。

## 6. 需求 — 代码 追溯矩阵

| 需求 | 实现位置 | 验证方式 |
|---|---|---|
| FR-ENV-01..07 | `apps/host/src/probes/*` | `VERIFICATION.md` §Phase1 实测输出 |
| FR-ENV-08 | `packages/protocol/src/probe.ts` 状态枚举 | 单元测试 + 实测 |
| FR-ENV-09..11 | `apps/host/src/env/*` | 实测创建环境 |
| FR-ENV-12..13 | `apps/host/src/providers/*` | 单元测试（路径映射、命令构造） |
| FR-TRAIN-05..09 | `apps/host/src/tasks/*` + `worker/ftstudio_worker/*` | 集成测试 |
| FR-TRAIN-10 | `worker/ftstudio_worker/engines/*` | 真实训练验证 |
