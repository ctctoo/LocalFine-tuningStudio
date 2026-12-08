# 通信协议 (PROTOCOL)

两段协议，两套通道，但**共用同一事件信封**。

- **P1：Core ↔ Worker** — stdin/stdout，行分隔 JSON（JSONL，UTF-8，`\n` 结尾）。
- **P2：Desktop ↔ Core** — HTTP 取快照 + WebSocket 推事件。

## 1. 事件信封

```json
{
  "v": 1,
  "event": "training_progress",
  "ts": "2026-12-08T01:40:00.000Z",
  "seq": 128,
  "task_id": "tsk_01HQ...",
  "payload": { }
}
```

- `v`：协议版本，不兼容变更递增。接收方遇到未知 `v` 必须报 `FT-E5001` 而非静默丢弃。
- `seq`：发送方单调递增，用于丢失检测与补发。
- `payload`：事件专属结构，**由 `packages/protocol` 的 zod schema 校验**；校验失败丢弃该行并记 `FT-E5002`，不得让脏数据进入 UI 或 DB。

## 2. 事件类型（P1 Core↔Worker）

| event | 方向 | payload 关键字段 |
|---|---|---|
| `worker_ready` | W→C | `pid` `python` `version` `worker_version` `capabilities[]` |
| `worker_pong` | W→C | `of`(命令 id) |
| `environment_check` | W→C | `checks:[{name,status,version,detail}]` |
| `probe_result` | W→C | `probes:[...]` |
| `task_created` | W→C | `task_id` `engine` |
| `task_started` | W→C | `task_id` `total_steps` `engine_version` |
| `training_progress` | W→C | `step` `total_steps` `loss` `lr` `epoch` `speed` `gpu_util` `gpu_mem_mb` |
| `training_log` | W→C | `level` `message` `source` |
| `checkpoint_saved` | W→C | `path` `step` `kind` `resumable` |
| `task_completed` | W→C | `final_loss` `artifacts[]` |
| `task_failed` | W→C | `error_code` `message` `traceback?` |
| `task_cancelled` | W→C | `stopped_at_step` |

## 3. 命令（C→W）

```json
{ "type": "command", "id": "cmd_1", "command": "environment_check", "payload": {} }
```

| command | payload | 说明 |
|---|---|---|
| `ping` | `{}` | 存活探测，回 `worker_pong` |
| `environment_check` | `{"roots": {...}}` | 训练依赖体检 |
| `probe` | `{}` | 训练侧能力自检 |
| `start_task` | `{"task_id","config","paths"}` | Phase 3 |
| `stop_task` | `{"task_id","mode":"checkpoint"\|"abort"}` | `abort` 也必须先尝试存检查点 |
| `resume_task` | `{"task_id","checkpoint_path"}` | Phase 3 |
| `shutdown` | `{}` | 优雅退出 |

命令必须回执：要么对应事件，要么 `command_rejected`（含 `error_code`）。

## 4. HTTP API（P2）

Base：`http://127.0.0.1:<port>`，仅绑定回环。除 `/api/health` 外均需 `X-FT-Token`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | `{ok, version, uptime_ms, pid}` |
| GET | `/api/core/info` | 数据目录、端口、DB 版本 |
| GET | `/api/probes/report` | 完整探测报告（缓存快照） |
| POST | `/api/probes/refresh` | 重新探测，`?scope=all\|os\|gpu\|python` |
| GET | `/api/runtimes` | Provider 列表 + 能力矩阵 |
| GET | `/api/environments` | 环境列表 |
| POST | `/api/environments` | `{runtime_id, name, python_version, manager?}` |
| DELETE | `/api/environments/:id` | |
| POST | `/api/environments/:id/verify` | 完整性检测 |
| GET | `/api/tasks` | 任务列表（Phase 3） |
| GET | `/api/tasks/:id/logs?offset&limit` | 日志分页（Phase 3） |

错误统一：

```json
{ "ok": false, "error": { "code": "FT-E1102", "message": "uv 不可用", "detail": "..." } }
```

## 5. WebSocket

`ws://127.0.0.1:<port>/ws?token=<one-time-token>`。连接后先发：

```json
{ "v":1, "event":"core_snapshot", "ts":"...", "seq":0,
  "payload": { "probes": {...}, "runtimes": [...], "environments": [...], "tasks": [...] } }
```

之后按 §2 推送。客户端断线重连时可带 `?since=<seq>` 请求补发（环形缓冲保留最近 500 条）。

心跳：Core 每 15s 发 `ping` 帧，30s 无 `pong` 判定客户端失联（不中断训练，仅停推送）。

## 6. 错误码

| 码 | 含义 |
|---|---|
| FT-E1001 | 命令不存在 |
| FT-E1002 | 命令超时 |
| FT-E1101 | Python 解释器不可用 |
| FT-E1102 | uv 不可用（降级 venv） |
| FT-E1103 | 环境创建失败 |
| FT-E1104 | 依赖安装失败 |
| FT-E1105 | 环境完整性检查失败 |
| FT-E1201 | WSL 不可用 / 无发行版 |
| FT-E1202 | WSL 命令执行失败 |
| FT-E1203 | 路径映射失败 |
| FT-E2001 | 非法任务状态跃迁 |
| FT-E2002 | 训练启动失败 |
| FT-E2003 | 检查点不存在 / 不可恢复 |
| FT-E3001 | 数据集格式非法 |
| FT-E4001 | 模型目录结构不符合 HF 格式 |
| FT-E5001 | 协议版本不兼容 |
| FT-E5002 | 事件 schema 校验失败 |
| FT-E5003 | Worker 意外退出 |
| FT-E5004 | Worker 握手超时 |
| FT-E9001 | 路径越权（path traversal） |
| FT-E9002 | 内部错误 |
