# QLoRA 实施计划（修订版）

> 状态：待批准。仅计划，未改动代码。
> 修订说明：初版把"本机 CUDA 13.2 能否跑 bnb"当作是否开发的前提，方向错误。产品功能不应由某一台机器的环境决定。本版把环境差异下沉为**能力矩阵 + 依赖安装动作**，实现本身与机器解耦。

## 0. 设计原则（本次修订的核心）

1. **功能完整性由代码保证**，不由"我手上这台机器能否验证"决定。
2. **环境差异只影响"能否运行"，不影响"是否支持"**：缺依赖时 UI 显示原因并提供安装入口，而不是把功能藏起来。
3. **依赖安装是产品能力**，不是开发者手工在某个 venv 里 `pip install`。用户不该知道我用了哪条命令。
4. **验证要诚实**：能在本机跑就报实测数字；跑不了就写明"代码完成、未在真实环境验证"，不允许用"应该可以"顶替。

## 1. 现状

| 层 | 现状 |
|---|---|
| UI | 有 QLoRA 选项与量化参数面板 |
| 显存估算 | 已按 4bit 建模（0.65 B/param） |
| API | `POST /api/tasks` 不接收 `quant` |
| 任务管理 | `configRepo.create` 中 `quant` 硬编码 `null` |
| 引擎适配 | `peft_trainer.py` 丢弃 quant |
| 训练器 | 无 `BitsAndBytesConfig`，method 仅用于记录 |
| 能力矩阵 | `bitsandbytes_4bit` 硬编码 `conditional`，不随环境变化 |
| 依赖管理 | 已有 `POST /api/environments/:id/install`（此前装 torch 用过），但训练页未接入 |

**当前行为**：点 QLoRA 实际以 bf16 训练，界面声称 4bit。这必须修——不是"加上 QLoRA"，而是"兑现已有承诺"。

## 2. 目标与验收

**目标**：QLoRA 作为一等训练方式实现；在具备 bitsandbytes 的环境上真实以 4bit 训练；不具备时给出可执行的修复路径。

验收：

1. 训练日志可见真实 4bit 配置（nf4 / double quant / compute dtype），不是标签
2. 缺 bnb 时：创建任务失败并给出错误码；训练页提供「安装 bitsandbytes」入口，装完无需重启应用即可重试
3. 能力矩阵 `bitsandbytes_4bit` 由 runtime probe 真实结果驱动（有→版本，无→no + 原因）
4. 在同模型同参数下给出 QLoRA 与 LoRA 的显存对比（有环境则实测，无则明确标注未测）
5. adapter 导出 / 合并 / 对比三项回归不破
6. 检查点恢复在 4bit 下可用
7. 测试 ≥ 105，typecheck/build 全绿

## 3. 改动清单

### M1 链路（后端，与环境无关）

| 文件 | 改动 |
|---|---|
| `routes.ts` | `POST /api/tasks` 接收并透传 `quant` |
| `tasks/manager.ts` | 入参加 `quant`；写入 config 取代硬编码 `null`；**fingerprint 纳入 quant**（否则不同量化配置会复用同一 config） |
| `engines/peft_trainer.py` | 翻译 `quant`（quantType / doubleQuant / computeDtype）进训练配置 |
| `engines/trainer_peft.py` | `method == 'qlora'` 时构造 `BitsAndBytesConfig` 并加载；`prepare_model_for_kbit_training` + `enable_input_require_grads` |
| `views/TrainingView.vue` | 提交时带 `quant`（当前未发送） |

技术约束（写进代码注释，避免后人踩）：
- 4bit 基座不可训练，LoRA 注入必须在 `prepare_model_for_kbit_training` 之后
- 4bit + 梯度检查点需 `use_reentrant=False`
- `resume` 需重建量化基座后加载 adapter
- 4bit 只能驻留 GPU（`device_map` 必须落到 cuda），CPU 上无意义

### M2 能力矩阵（数据驱动）

- `providers/wsl.ts` / `providers/windows.ts`：`bitsandbytes_4bit` 读取 runtime probe 依赖列表
  - 有 bnb + CUDA 可用 → `yes`，附版本证据
  - 有 bnb 但 CUDA 不可用 → `no`，原因写明
  - 无 bnb → `no`，原因「环境内未安装 bitsandbytes」，并带可执行动作
- 移除现在的无条件 `conditional`——它让界面永远含糊

### M3 依赖安装作为产品动作

- 训练页在 QLoRA 因缺依赖被禁时，显示「安装 bitsandbytes」按钮
- 调用既有 `POST /api/environments/:id/install`，走实时进度事件（该接口此前已验证可用）
- 安装完成后重新探测该运行时 → 能力矩阵刷新 → 按钮自动解禁
- 全过程不需要用户敲命令，也不需要重启应用

### M4 验证（按可验证程度分层）

| 层 | 内容 | 说明 |
|---|---|---|
| A 无需 bnb | quant 透传、fingerprint 去重、缺依赖报错、显存估算、模板渲染 | 单元测试覆盖，任何机器都能跑 |
| B 需 bnb | tiny 全流程、0.6B 训练、检查点恢复、导出/合并/对比回归 | 在具备 bnb 的环境执行，记录实测 |
| C 显存对比 | 同模型 LoRA vs QLoRA 峰值 | 有 B 才能给数字；无则标注"未实测" |

若 B 在本机因 CUDA 13.2 与 bnb 内核不匹配而无法执行：**代码照常交付**，在 `VERIFICATION.md` 写明"代码完成、真实运行未验证"，并把 bnb 版本/CUDA 组合作为已知限制记录。不因此删减实现。

### M5 收尾

- `docs/TRAINING_WORKFLOW.md` 补 QLoRA（含实测或未测声明）
- `docs/VERIFICATION.md` 记录分层验证结果
- 提交（`index.ts`/`routes.ts` 仍混有未提交的评估代码，需精确暂存）

## 4. 风险

| 风险 | 影响 | 应对 |
|---|---|---|
| bnb 内核与特定 CUDA 版本不匹配 | 某些环境跑不了 | 能力矩阵如实报告 + 依赖安装入口；不阻塞实现 |
| 4bit + 梯度检查点反传异常 | 训练中断 | `use_reentrant=False` + `enable_input_require_grads` |
| 4bit 恢复训练状态不一致 | 恢复失败 | 重建量化基座，只加载 adapter |
| 显存估算偏差 | 误导用户 | 有实测则校准；无实测标注"近似" |
| 合并 4bit adapter 数值偏差 | 产物不可用 | 合并仍以 bf16 基座进行，产物自检 |

## 5. 交付顺序

M1 → M2 → M3 → A 类测试 →（有环境则 M4-B/C）→ M5。

M1/M2/M3 不依赖任何特定机器，可以立即开始；M4-B 的结果只决定"我能声称验证到什么程度"，不决定"功能是否存在"。

---

## 7. 实施结果（M1–M3 + A 类测试已完成）

### 已实现

| 模块 | 结果 |
|---|---|
| 路由 | `POST /api/tasks` 接收 `quant` 并透传 |
| 任务管理 | quant 归一化后写入 `training_configs`；**纳入配置指纹**（nf4/fp4、double quant 开关不再共用一条记录） |
| 引擎适配 | `peft_trainer.py` 仅对 qlora 写入 `quant` |
| 训练器 | `BitsAndBytesConfig` + `prepare_model_for_kbit_training` + `enable_input_require_grads`；梯度检查点使用 `use_reentrant=False`；4bit 下跳过 `model.to(cuda)`，由 `device_map` 落地 |
| 能力矩阵 | `bitsandbytes_4bit` 由运行时探测的 `packages` 驱动，四态：不可用 / 未探测 / 缺包 / CUDA 不可用 / 可用 |
| 依赖安装 | 训练页「安装 bitsandbytes」调用环境安装接口，完成后自动重新探测 |
| 前端 | 提交时携带 quant；QLoRA 不可用时禁用启动按钮并给原因 |

### 实测（本机，WSL）

| 项 | 结果 |
|---|---|
| 量化配置落库 | `{"quantType":"fp4","doubleQuant":false,"computeDtype":"float16"}` 正确写入 |
| 缺 bnb 时创建/启动 | 启动返回 `FT_E1102`，任务转为 `FAILED`（原先会卡在 `VALIDATING`） |
| 能力矩阵 | 两个运行时均为 `no` + 「环境内未安装 bitsandbytes」 |
| LoRA 回归 | 22 步完成，loss 6.2531 → 6.2172，原有路径未被破坏 |
| A 类测试 | 119 通过（新增 quant 归一化 / 指纹 / 能力判定 / 依赖映射） |

### 未验证（如实记录）

本机 `bitsandbytes` 未安装，**4bit 真实训练未执行**。M4-B/C（真实 4bit 训练、显存对比）需要在装有 bitsandbytes 且 CUDA 版本匹配的环境中进行。
按计划，这属于验证边界，不影响功能交付；结论以「代码完成、真实 4bit 训练未验证」记录，不用推断代替实测。
