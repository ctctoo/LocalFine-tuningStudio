-- 004_evaluations.sql — 测试集批量评估（Phase 4）
-- 一次评估 = 在同一验证集上顺序运行 base / adapter 两个变体，结果与日志落盘可复查。
CREATE TABLE IF NOT EXISTS evaluations (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  model_id TEXT,
  environment_id TEXT,
  runtime_id TEXT,
  dataset_version_id TEXT,
  state TEXT NOT NULL DEFAULT 'CREATED',
  adapter_path TEXT,
  eval_path TEXT,
  options_json TEXT NOT NULL DEFAULT '{}',
  results_json TEXT,
  log_path TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_evaluations_state ON evaluations(state);
CREATE INDEX IF NOT EXISTS idx_evaluations_task ON evaluations(task_id);