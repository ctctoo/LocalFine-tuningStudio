-- 002_settings.sql — 应用配置、允许根，以及 Phase 2 需要的明细列
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 模型识别明细（文件清单、adapter 信息等）落 JSON，避免为展示字段建一堆空列
ALTER TABLE models ADD COLUMN detail_json TEXT;

-- 数据集的结构画像与最近一次校验报告
ALTER TABLE datasets ADD COLUMN profile_json TEXT;
ALTER TABLE datasets ADD COLUMN validation_json TEXT;

CREATE INDEX IF NOT EXISTS idx_dataset_versions_dataset ON dataset_versions(dataset_id, version);
CREATE INDEX IF NOT EXISTS idx_models_path ON models(path);
CREATE INDEX IF NOT EXISTS idx_datasets_path ON datasets(path);
