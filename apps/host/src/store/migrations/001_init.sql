-- 001_init.sql — 初始 schema（见 docs/DATA_MODEL.md）
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runtimes (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL,
  distro            TEXT,
  label             TEXT NOT NULL,
  capabilities_json TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  description   TEXT,
  runtime_id    TEXT REFERENCES runtimes(id) ON DELETE SET NULL,
  base_model_id TEXT,
  dataset_id    TEXT,
  method        TEXT,
  status        TEXT NOT NULL DEFAULT 'active',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS environments (
  id             TEXT PRIMARY KEY,
  runtime_id     TEXT NOT NULL REFERENCES runtimes(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  root_path      TEXT NOT NULL,
  host_path      TEXT,
  python_version TEXT,
  manager        TEXT NOT NULL,
  status         TEXT NOT NULL,
  lock_hash      TEXT,
  template_id    TEXT,
  deps_json      TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (runtime_id, name)
);

CREATE TABLE IF NOT EXISTS models (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  path            TEXT NOT NULL,
  kind            TEXT NOT NULL,
  architecture    TEXT,
  params_count    INTEGER,
  hidden_size     INTEGER,
  num_layers      INTEGER,
  vocab_size      INTEGER,
  dtype           TEXT,
  quantization    TEXT,
  sha256_manifest TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  deleted_at      TEXT
);

CREATE TABLE IF NOT EXISTS datasets (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  path            TEXT NOT NULL,
  format          TEXT NOT NULL,
  schema_kind     TEXT NOT NULL,
  field_map_json  TEXT,
  sample_count    INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  deleted_at      TEXT
);

CREATE TABLE IF NOT EXISTS dataset_versions (
  id                TEXT PRIMARY KEY,
  dataset_id        TEXT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  version           INTEGER NOT NULL,
  path              TEXT NOT NULL,
  train_path        TEXT,
  val_path          TEXT,
  split_ratio       REAL NOT NULL DEFAULT 0.05,
  sample_count      INTEGER NOT NULL DEFAULT 0,
  train_count       INTEGER NOT NULL DEFAULT 0,
  val_count         INTEGER NOT NULL DEFAULT 0,
  token_stats_json  TEXT,
  checksum          TEXT,
  operations_json   TEXT,
  created_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS training_configs (
  id          TEXT PRIMARY KEY,
  method      TEXT NOT NULL,
  engine      TEXT NOT NULL,
  preset      TEXT NOT NULL DEFAULT 'custom',
  base_json   TEXT NOT NULL,
  lora_json   TEXT,
  quant_json  TEXT,
  fingerprint TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS training_tasks (
  id             TEXT PRIMARY KEY,
  project_id     TEXT REFERENCES projects(id) ON DELETE SET NULL,
  environment_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
  runtime_id     TEXT REFERENCES runtimes(id) ON DELETE SET NULL,
  config_id      TEXT REFERENCES training_configs(id) ON DELETE SET NULL,
  model_id       TEXT REFERENCES models(id) ON DELETE SET NULL,
  dataset_version_id TEXT REFERENCES dataset_versions(id) ON DELETE SET NULL,
  state          TEXT NOT NULL,
  pid            INTEGER,
  started_at     TEXT,
  finished_at    TEXT,
  current_step   INTEGER NOT NULL DEFAULT 0,
  total_steps    INTEGER NOT NULL DEFAULT 0,
  exit_code      INTEGER,
  error_code     TEXT,
  error_message  TEXT,
  log_path       TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_state ON training_tasks(state);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON training_tasks(project_id);

CREATE TABLE IF NOT EXISTS training_metrics (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    TEXT NOT NULL REFERENCES training_tasks(id) ON DELETE CASCADE,
  step       INTEGER NOT NULL,
  epoch      REAL,
  loss       REAL,
  eval_loss  REAL,
  lr         REAL,
  speed      REAL,
  gpu_util   REAL,
  gpu_mem_mb REAL,
  ts         TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_metrics_task_step ON training_metrics(task_id, step);

CREATE TABLE IF NOT EXISTS checkpoints (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES training_tasks(id) ON DELETE CASCADE,
  step       INTEGER NOT NULL,
  path       TEXT NOT NULL,
  size_bytes INTEGER,
  kind       TEXT NOT NULL DEFAULT 'adapter',
  resumable  INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_task ON checkpoints(task_id, step);

CREATE TABLE IF NOT EXISTS experiment_records (
  id                       TEXT PRIMARY KEY,
  task_id                  TEXT NOT NULL REFERENCES training_tasks(id) ON DELETE CASCADE,
  config_id                TEXT REFERENCES training_configs(id) ON DELETE SET NULL,
  environment_snapshot_json TEXT,
  dataset_version_id       TEXT,
  model_id                 TEXT,
  final_loss               REAL,
  best_eval_loss           REAL,
  notes                    TEXT,
  created_at               TEXT NOT NULL
);

-- 孤儿进程登记：Core 崩溃后下次启动据此清理残留 Worker
CREATE TABLE IF NOT EXISTS process_registry (
  pid        INTEGER PRIMARY KEY,
  task_id    TEXT,
  runtime_id TEXT,
  started_at TEXT NOT NULL
);
