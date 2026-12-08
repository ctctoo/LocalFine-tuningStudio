# 数据模型 (DATA_MODEL)

## 1. 原则

数据库**只存元数据、路径与关联关系**；模型权重、数据集、日志、检查点、导出产物落在文件系统。所有表带 `created_at` / `updated_at`（ISO8601 UTC 字符串）。

SQLite 选项：`journal_mode=WAL`、`foreign_keys=ON`、`busy_timeout=5000`。

## 2. 迁移机制

`apps/host/src/store/migrations/` 下按序号命名 `001_init.sql`、`002_xxx.sql`。启动时：
1. 读 `schema_migrations(version, applied_at)`；
2. 按序执行未应用的迁移，**在单事务内**；
3. 任一步失败则回滚并中止启动（不允许半迁移状态）。

## 3. 表结构

### projects
| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | `prj_` + ulid |
| name | TEXT NOT NULL | |
| description | TEXT | |
| runtime_id | TEXT FK runtimes | 默认运行环境 |
| base_model_id | TEXT FK models | |
| dataset_id | TEXT FK datasets | |
| method | TEXT | `lora` / `qlora` |
| status | TEXT | `active` / `archived` |

### runtimes
| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | `rt_win` / `rt_wsl:<distro>` |
| kind | TEXT | `windows-native` / `wsl` |
| distro | TEXT | WSL 发行版名，Windows 为空 |
| label | TEXT | |
| capabilities_json | TEXT | 能力矩阵快照 |

### environments
| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | |
| runtime_id | TEXT FK | |
| name | TEXT | |
| root_path | TEXT | runtime 视角路径 |
| host_path | TEXT | 宿主视角路径（WSL 时非空） |
| python_version | TEXT | |
| manager | TEXT | `uv` / `venv` |
| status | TEXT | `creating / ready / broken / installing` |
| lock_hash | TEXT | 依赖锁摘要 |
| template_id | TEXT | 来源模板 |
| deps_json | TEXT | `{torch, transformers, peft, ...}` 版本快照 |

### models
| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | |
| name | TEXT | |
| path | TEXT | |
| kind | TEXT | `base / lora_adapter / merged / quantized / unverified` |
| architecture | TEXT | 如 `Qwen2ForCausalLM` |
| params_count | INTEGER | 参数量 |
| hidden_size / num_layers / vocab_size | INTEGER | 结构摘要 |
| dtype | TEXT | |
| quantization | TEXT | |
| sha256_manifest | TEXT | 权重清单摘要 |

### datasets
| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | |
| name | TEXT | |
| path | TEXT | 原始文件 |
| format | TEXT | `jsonl / json / csv` |
| schema_kind | TEXT | `alpaca / sharegpt / messages / custom` |
| field_map_json | TEXT | 字段映射 |
| sample_count | INTEGER | |

### dataset_versions
| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | |
| dataset_id | TEXT FK | |
| version | INTEGER | 自增 |
| path | TEXT | 处理产物路径 |
| train_path / val_path | TEXT | 划分结果 |
| split_ratio | REAL | |
| sample_count / train_count / val_count | INTEGER | |
| token_stats_json | TEXT | 分位数、超长样本数 |
| checksum | TEXT | |
| operations_json | TEXT | 处理记录（可追溯） |

### training_tasks
| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | `tsk_` |
| project_id / environment_id | TEXT FK | |
| runtime_id | TEXT FK | |
| config_id | TEXT FK training_configs | |
| state | TEXT | 见状态机 |
| pid / pgid | INTEGER | 用于孤儿清理 |
| started_at / finished_at | TEXT | |
| current_step / total_steps | INTEGER | |
| exit_code | INTEGER | |
| error_code | TEXT | |
| log_path | TEXT | |

### training_configs
| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | |
| method | TEXT | lora / qlora |
| base_json | TEXT | epochs/batch/lr/... |
| lora_json | TEXT | rank/alpha/dropout/target_modules/bias |
| quant_json | TEXT | quant_type/4bit/double_quant/compute_dtype |
| preset | TEXT | low_vram / balanced / perf / custom |
| fingerprint | TEXT | 规范化哈希，用于实验去重比对 |
| engine | TEXT | `llama-factory` 等 |

### training_metrics
| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER PK AUTOINCREMENT | |
| task_id | TEXT FK | |
| step | INTEGER | |
| epoch | REAL | |
| loss / eval_loss / lr / speed | REAL | |
| gpu_util / gpu_mem_mb | REAL | |
| ts | TEXT | |

索引：`(task_id, step) UNIQUE`，写入去重。

### checkpoints
| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | |
| task_id | TEXT FK | |
| step | INTEGER | |
| path | TEXT | |
| size_bytes | INTEGER | |
| kind | TEXT | `full / adapter` |
| resumable | INTEGER | 0/1 |

### experiment_records
| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | |
| task_id | TEXT FK | |
| config_id | TEXT FK | |
| environment_snapshot_json | TEXT | python/torch/cuda/driver 版本 |
| dataset_version_id | TEXT FK | |
| model_id | TEXT FK | |
| final_loss / best_eval_loss | REAL | |
| notes | TEXT | |

## 4. 一致性约束

- `training_tasks.state` 变更必须经过状态机校验（见 `tasks/machine.ts`），非法跃迁写 `FT-E2003` 并拒绝。
- 删除 `models` / `datasets` 采用软删除（`deleted_at`），因为可能被历史实验引用。
- `dataset_versions.checksum` 变化 → 引用它的实验记录标记 `stale`。
