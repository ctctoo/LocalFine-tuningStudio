-- 003_checkpoint_unique.sql — 检查点去重
-- 现象：多次运行/重复扫描会把同一个检查点重复写入。
-- 约束：同一任务下同一路径只允许一条记录。
DELETE FROM checkpoints
WHERE rowid NOT IN (
  SELECT MIN(rowid) FROM checkpoints GROUP BY task_id, path
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_checkpoints_task_path ON checkpoints(task_id, path);
