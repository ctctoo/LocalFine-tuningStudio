# 开发计划 (DEVELOPMENT_PLAN)

## 阶段总览

| 阶段 | 目标 | 状态 |
|---|---|---|
| P1 | 工程骨架 + 双运行环境 + 探测 + uv/venv 环境 + Worker 通信 + Dashboard | **进行中 → 已实现并验证** |
| P2 | 模型导入识别 + 数据集校验/清洗/划分/Token 统计 | **已实现并实测（Token 统计受依赖缺失限制）** |
| P3 | 训练引擎适配 + LoRA + 预检查 + 实时监控 + 检查点/恢复 | **已实现并端到端实测（引擎为 transformers+PEFT）** |
| P4 | 产物管理 / 导出 / 合并 / 对比 / 实验记录 / 运行模型 | **已实现并实测（批量评估、合并、Prompt 对比、运行模型 Playground）** |
| P5 | Unsloth / TRL / GGUF / 多卡 / 远程 Linux | 未开始（不影响 MVP 独立交付） |

## P1 交付清单与验收

| 项 | 产物 | 验收 |
|---|---|---|
| 工程初始化 | npm workspaces + TS strict + Vite | `npm run build` 通过 |
| 共享协议 | `packages/protocol` zod schema + 错误码 | 单元测试通过 |
| SQLite | `apps/host/src/store/*` + `001_init.sql` | 迁移可重复执行幂等 |
| Windows Provider | `providers/windows.ts` | 真实探测输出 |
| WSL Provider | `providers/wsl.ts` | 代码完成；本机 `wsl.exe` 被策略拦截，**标记未实测** |
| 系统/GPU 探测 | `probes/*` | 与 `nvidia-smi` 手工输出一致 |
| uv 环境 | `env/create.ts` | 真实创建 venv 并安装依赖 |
| Worker 通信 | `ipc/supervisor.ts` + `worker/` | 真实拉起并握手 |
| Dashboard | `views/Dashboard.vue` | 显示真实 GPU/环境状态 |

## P2 交付清单（已实现）

| 项 | 产物 | 状态 |
|---|---|---|
| 模型目录导入 | `apps/host/src/models/inspect.ts` | ✅ 解析 config / 权重分片 / 索引 / adapter / tokenizer |
| 模型分类 | base / lora_adapter / merged / quantized / unverified | ✅ 按文件内容判定，不猜目录名 |
| 参数量 | safetensors 索引精确值，或按结构推算并标注来源 | ✅ `paramsSource` 三态 |
| 数据集导入 | `apps/host/src/datasets/parse.ts` | ✅ JSONL 流式 / JSON / CSV(RFC4180) |
| 结构识别 | alpaca / sharegpt / messages / custom | ✅ 200 条投票 + 字段集 |
| 全量校验 | `datasets/validate.ts` | ✅ 7 类问题，含样本索引 |
| 预览 | `GET /api/datasets/:id/preview` | ✅ 对话/原文两种视图，分页 |
| 划分与版本 | `datasets/service.ts` + `dataset_versions` | ✅ 确定性洗牌 + 校验和 + dataset_info.json |
| Token 统计 | 调用目标模型 tokenizer | ⚠️ 依赖 transformers；缺失时返回 `unavailable` 并说明原因 |

验收：导入真实结构模型目录与三种格式数据集，生成了可被 LLaMA-Factory 读取的 train/val 文件。
**限制**：本机无法访问 Hugging Face，未能用真实公开权重验证（详见 VERIFICATION §3）。

## P3 交付清单（已实现并实测）

| 项 | 产物 |
|---|---|
| 引擎适配层 | `worker/ftstudio_worker/engines/{base,peft_trainer,trainer_peft}.py` |
| 训练执行 | 手写训练循环（AdamW / 梯度累积 / 余弦调度 / 检查点） |
| 任务编排 | `apps/host/src/tasks/manager.ts`（状态机 + 路径映射 + 事件落库） |
| 实时指标 | `training_metrics` 表 + WS 事件 + 前端 SVG 曲线 |
| 检查点 | 每 save_steps 保存，DB 登记，`resumable` 判定 |
| 停止 / 恢复 | stop（优雅 terminate → 强杀树）；resume 从最新可恢复检查点加载 |
| 训练页 / 监控页 | 创建并启动、监控面板 |

验收：在 WSL（Python 3.11 / torch 2.15 cu132 / RTX 4070）上完成 LoRA 训练，
54 步 loss 6.2756 → 6.1417，产出 adapter 与 5 个检查点，并验证了检查点恢复。

**偏离**：引擎用 transformers+PEFT 而非 LLaMA-Factory，理由见 `ARCHITECTURE.md` ADR-007。

## P4 交付清单（已实现并实测）

| 项 | 产物 |
|---|---|
| eval loss | trainer_peft.py 每 eval_steps 在验证集计算；DB `training_metrics.eval_loss`；前端双曲线 |
| 实验归档 | `experiment_records` 自动写入配置、环境快照、数据集版本、final/best loss |
| 实验对比 | `GET /api/experiments` + `/experiments` 页，勾选两条对比 13 项 |
| Adapter 导出 | `POST /api/tasks/:id/export`，5 文件 + sha256 manifest |
| 批量评估 | `worker/tools/batch_eval.py` + `eval_runner.py` + `tasks/eval.ts` + `/evaluations` 页；base vs adapter 真实 loss 与生成对比 |
| Adapter 合并 | `merge_runner.py` + `tasks/merge.ts`；CPU 合并、产物自检、`merge_manifest.json`（sha256） |
| Prompt 对比 | `compare_runner.py` + `tasks/compare.ts`；同一组 Prompt 依次跑基座与 adapter |
| 运行模型 | `run_runner.py` + `tasks/runner.ts` + `/runner` 页；常驻进程、流式输出、可中断、多轮上下文、基座+Adapter 加载 |

P4 全部交付项已完成。运行模型仅覆盖加载与对话；**不提供** OpenAI 兼容的对外服务端点（列为 P5）。

## 验证纪律

每阶段收尾必须执行：

```bash
npm run typecheck      # tsc --noEmit（全 workspace）
npm run build          # 前端与 host 构建
npm run test           # vitest
python -m compileall worker  # Python 语法/字节码检查
```

并在 `VERIFICATION.md` 记录：**实测通过 / 代码完成但未实测（附原因） / 未开始**。三者不得混淆。
