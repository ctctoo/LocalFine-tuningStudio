import type { Db } from './driver.js';
import type { DatasetDTO, EnvironmentDTO, EvaluationState, ModelDTO, TaskDTO, TaskState } from '@ft/protocol';
import { newId } from '../util/ids.js';

const now = () => new Date().toISOString();

/* ---------------------------------- runtimes --------------------------------- */

export interface RuntimeRow {
  id: string;
  kind: string;
  distro: string | null;
  label: string;
  capabilities_json: string | null;
}

export const runtimeRepo = {
  upsert(db: Db, r: RuntimeRow): void {
    db.run(
      `INSERT INTO runtimes (id, kind, distro, label, capabilities_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET label=excluded.label, capabilities_json=excluded.capabilities_json, updated_at=excluded.updated_at`,
      [r.id, r.kind, r.distro, r.label, r.capabilities_json, now(), now()],
    );
  },
  list(db: Db): RuntimeRow[] {
    return db.all<RuntimeRow>('SELECT * FROM runtimes ORDER BY id');
  },
  get(db: Db, id: string): RuntimeRow | undefined {
    return db.get<RuntimeRow>('SELECT * FROM runtimes WHERE id = ?', [id]);
  },
};

/* -------------------------------- environments ------------------------------- */

export interface EnvironmentRow {
  id: string;
  runtime_id: string;
  name: string;
  root_path: string;
  host_path: string | null;
  python_version: string | null;
  manager: string;
  status: string;
  lock_hash: string | null;
  template_id: string | null;
  deps_json: string | null;
  created_at: string;
  updated_at: string;
}

export function toEnvironmentDTO(r: EnvironmentRow): EnvironmentDTO {
  let deps: Record<string, string | null> = {};
  if (r.deps_json) {
    try {
      deps = JSON.parse(r.deps_json) as Record<string, string | null>;
    } catch {
      deps = {};
    }
  }
  return {
    id: r.id,
    runtimeId: r.runtime_id,
    name: r.name,
    rootPath: r.root_path,
    hostPath: r.host_path,
    pythonVersion: r.python_version,
    manager: r.manager === 'uv' ? 'uv' : r.manager === 'external' ? 'external' : 'venv',
    status: r.status as EnvironmentDTO['status'],
    lockHash: r.lock_hash,
    templateId: r.template_id,
    deps,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export const environmentRepo = {
  create(
    db: Db,
    input: {
      runtimeId: string;
      name: string;
      rootPath: string;
      hostPath: string | null;
      pythonVersion: string | null;
      manager: 'uv' | 'venv' | 'external';
      status: EnvironmentDTO['status'];
      deps?: Record<string, string | null>;
    },
  ): EnvironmentRow {
    const id = newId('env');
    db.run(
      `INSERT INTO environments (id, runtime_id, name, root_path, host_path, python_version, manager, status, deps_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.runtimeId,
        input.name,
        input.rootPath,
        input.hostPath,
        input.pythonVersion,
        input.manager,
        input.status,
        JSON.stringify(input.deps ?? {}),
        now(),
        now(),
      ],
    );
    const row = environmentRepo.get(db, id);
    if (!row) throw new Error('环境写入后读取失败');
    return row;
  },
  update(
    db: Db,
    id: string,
    patch: Partial<
      Pick<EnvironmentRow, 'status' | 'python_version' | 'lock_hash' | 'deps_json' | 'template_id' | 'manager' | 'host_path'>
    >,
  ): void {
    const fields: string[] = [];
    const params: (string | null)[] = [];
    const columns: [string, keyof typeof patch][] = [
      ['status', 'status'],
      ['python_version', 'python_version'],
      ['lock_hash', 'lock_hash'],
      ['deps_json', 'deps_json'],
      ['template_id', 'template_id'],
      ['manager', 'manager'],
      ['host_path', 'host_path'],
    ];
    for (const [column, key] of columns) {
      const value = patch[key];
      if (value !== undefined) {
        fields.push(`${column} = ?`);
        params.push(value);
      }
    }
    if (fields.length === 0) return;
    db.run(`UPDATE environments SET ${fields.join(', ')}, updated_at = ? WHERE id = ?`, [...params, now(), id]);
  },
  list(db: Db): EnvironmentRow[] {
    return db.all<EnvironmentRow>('SELECT * FROM environments ORDER BY created_at DESC');
  },
  get(db: Db, id: string): EnvironmentRow | undefined {
    return db.get<EnvironmentRow>('SELECT * FROM environments WHERE id = ?', [id]);
  },
  remove(db: Db, id: string): void {
    db.run('DELETE FROM environments WHERE id = ?', [id]);
  },
  countUsingTemplate(db: Db, templateId: string): number {
    const row = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM environments WHERE template_id = ?', [templateId]);
    return Number(row?.c ?? 0);
  },
};

/* ----------------------------------- models ---------------------------------- */

export interface ModelRow {
  id: string;
  name: string;
  path: string;
  kind: string;
  architecture: string | null;
  params_count: number | null;
  dtype: string | null;
  quantization: string | null;
  created_at: string;
  deleted_at: string | null;
}

export function toModelDTO(r: ModelRow): ModelDTO {
  return {
    id: r.id,
    name: r.name,
    path: r.path,
    kind: r.kind as ModelDTO['kind'],
    architecture: r.architecture,
    paramsCount: r.params_count,
    dtype: r.dtype,
    quantization: r.quantization,
    createdAt: r.created_at,
  };
}

/* ---------------------------------- datasets --------------------------------- */

export interface DatasetRow {
  id: string;
  name: string;
  path: string;
  format: string;
  schema_kind: string;
  field_map_json: string | null;
  sample_count: number;
  created_at: string;
  deleted_at: string | null;
}

export function toDatasetDTO(r: DatasetRow): DatasetDTO {
  let fieldMap: Record<string, string> = {};
  if (r.field_map_json) {
    try {
      fieldMap = JSON.parse(r.field_map_json) as Record<string, string>;
    } catch {
      fieldMap = {};
    }
  }
  return {
    id: r.id,
    name: r.name,
    path: r.path,
    format: r.format as DatasetDTO['format'],
    schemaKind: r.schema_kind as DatasetDTO['schemaKind'],
    fieldMap,
    sampleCount: r.sample_count,
    createdAt: r.created_at,
  };
}

/* ----------------------------------- tasks ----------------------------------- */

export interface TaskRow {
  id: string;
  project_id: string | null;
  environment_id: string | null;
  runtime_id: string | null;
  config_id: string | null;
  model_id: string | null;
  dataset_version_id: string | null;
  state: string;
  pid: number | null;
  started_at: string | null;
  finished_at: string | null;
  current_step: number;
  total_steps: number;
  exit_code: number | null;
  error_code: string | null;
  error_message: string | null;
  log_path: string | null;
}

export function toTaskDTO(r: TaskRow): TaskDTO {
  return {
    id: r.id,
    projectId: r.project_id,
    environmentId: r.environment_id,
    runtimeId: r.runtime_id,
    state: r.state as TaskState,
    pid: r.pid,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    currentStep: r.current_step,
    totalSteps: r.total_steps,
    exitCode: r.exit_code,
    errorCode: r.error_code,
    errorMessage: r.error_message,
    logPath: r.log_path,
  };
}

export const taskRepo = {
  list(db: Db, limit = 100): TaskRow[] {
    return db.all<TaskRow>('SELECT * FROM training_tasks ORDER BY created_at DESC LIMIT ?', [limit]);
  },
  get(db: Db, id: string): TaskRow | undefined {
    return db.get<TaskRow>('SELECT * FROM training_tasks WHERE id = ?', [id]);
  },
  byState(db: Db, states: TaskState[]): TaskRow[] {
    if (states.length === 0) return [];
    const placeholders = states.map(() => '?').join(',');
    return db.all<TaskRow>(`SELECT * FROM training_tasks WHERE state IN (${placeholders})`, states);
  },
};

/* ------------------------------ process registry ----------------------------- */

export const processRepo = {
  register(db: Db, pid: number, taskId: string | null, runtimeId: string | null): void {
    db.run('INSERT OR REPLACE INTO process_registry (pid, task_id, runtime_id, started_at) VALUES (?, ?, ?, ?)', [
      pid,
      taskId,
      runtimeId,
      now(),
    ]);
  },
  unregister(db: Db, pid: number): void {
    db.run('DELETE FROM process_registry WHERE pid = ?', [pid]);
  },
  list(db: Db): { pid: number; task_id: string | null; runtime_id: string | null; started_at: string }[] {
    return db.all('SELECT * FROM process_registry');
  },
};

/* ---------------------------------- settings --------------------------------- */

export const settingsRepo = {
  get(db: Db, key: string): string | null {
    const row = db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key]);
    return row?.value ?? null;
  },
  set(db: Db, key: string, value: string): void {
    db.run(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, value, now()],
    );
  },
  getJson<T>(db: Db, key: string, fallback: T): T {
    const raw = settingsRepo.get(db, key);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  },
  /** 用户显式授权的外部根目录（模型/数据集可能不在数据目录内） */
  extraRoots(db: Db): string[] {
    return settingsRepo.getJson<string[]>(db, 'roots.extra', []);
  },
  addRoot(db: Db, dir: string): string[] {
    const roots = settingsRepo.extraRoots(db);
    const resolved = dir.replace(/[\\/]+$/, '');
    if (!roots.some((r) => r.toLowerCase() === resolved.toLowerCase())) {
      roots.push(resolved);
      settingsRepo.set(db, 'roots.extra', JSON.stringify(roots));
    }
    return roots;
  },
  removeRoot(db: Db, dir: string): string[] {
    const roots = settingsRepo.extraRoots(db).filter((r) => r.toLowerCase() !== dir.toLowerCase());
    settingsRepo.set(db, 'roots.extra', JSON.stringify(roots));
    return roots;
  },
};

/* ------------------------------- model helpers ------------------------------- */

export interface ModelDetailRow extends ModelRow {
  hidden_size: number | null;
  num_layers: number | null;
  vocab_size: number | null;
  detail_json: string | null;
}

export const modelRepo = {
  create(
    db: Db,
    input: {
      name: string;
      path: string;
      kind: string;
      architecture: string | null;
      paramsCount: number | null;
      hiddenSize: number | null;
      numLayers: number | null;
      vocabSize: number | null;
      dtype: string | null;
      quantization: string | null;
      detailJson: string;
    },
  ): string {
    const existing = modelRepo.findByPath(db, input.path);
    const id = existing?.id ?? newId('mdl');
    if (existing) {
      db.run(
        `UPDATE models SET name=?, kind=?, architecture=?, params_count=?, hidden_size=?, num_layers=?, vocab_size=?,
         dtype=?, quantization=?, detail_json=?, updated_at=?, deleted_at=NULL WHERE id=?`,
        [
          input.name,
          input.kind,
          input.architecture,
          input.paramsCount,
          input.hiddenSize,
          input.numLayers,
          input.vocabSize,
          input.dtype,
          input.quantization,
          input.detailJson,
          now(),
          id,
        ],
      );
      return id;
    }
    db.run(
      `INSERT INTO models (id, name, path, kind, architecture, params_count, hidden_size, num_layers, vocab_size, dtype, quantization, detail_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.name,
        input.path,
        input.kind,
        input.architecture,
        input.paramsCount,
        input.hiddenSize,
        input.numLayers,
        input.vocabSize,
        input.dtype,
        input.quantization,
        input.detailJson,
        now(),
        now(),
      ],
    );
    return id;
  },
  findByPath(db: Db, path: string): ModelDetailRow | undefined {
    return db.get<ModelDetailRow>('SELECT * FROM models WHERE path = ? AND deleted_at IS NULL', [path]);
  },
  get(db: Db, id: string): ModelDetailRow | undefined {
    return db.get<ModelDetailRow>('SELECT * FROM models WHERE id = ? AND deleted_at IS NULL', [id]);
  },
  list(db: Db): ModelDetailRow[] {
    return db.all<ModelDetailRow>('SELECT * FROM models WHERE deleted_at IS NULL ORDER BY created_at DESC');
  },
  softDelete(db: Db, id: string): void {
    db.run('UPDATE models SET deleted_at=?, updated_at=? WHERE id=?', [now(), now(), id]);
  },
};

export interface MetricRow {
  step: number;
  loss: number | null;
  eval_loss: number | null;
  lr: number | null;
  epoch: number | null;
  gpu_util: number | null;
  gpu_mem_mb: number | null;
}

/* ------------------------------ dataset helpers ------------------------------ */

export interface DatasetDetailRow extends DatasetRow {
  profile_json: string | null;
  validation_json: string | null;
}

export const datasetRepo = {
  create(
    db: Db,
    input: {
      name: string;
      path: string;
      format: string;
      schemaKind: string;
      fieldMap: Record<string, string>;
      sampleCount: number;
      profileJson: string;
      validationJson: string;
    },
  ): string {
    const existing = datasetRepo.findByPath(db, input.path);
    const id = existing?.id ?? newId('ds');
    if (existing) {
      db.run(
        `UPDATE datasets SET name=?, format=?, schema_kind=?, field_map_json=?, sample_count=?, profile_json=?, validation_json=?, updated_at=?, deleted_at=NULL WHERE id=?`,
        [
          input.name,
          input.format,
          input.schemaKind,
          JSON.stringify(input.fieldMap),
          input.sampleCount,
          input.profileJson,
          input.validationJson,
          now(),
          id,
        ],
      );
      return id;
    }
    db.run(
      `INSERT INTO datasets (id, name, path, format, schema_kind, field_map_json, sample_count, profile_json, validation_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.name,
        input.path,
        input.format,
        input.schemaKind,
        JSON.stringify(input.fieldMap),
        input.sampleCount,
        input.profileJson,
        input.validationJson,
        now(),
        now(),
      ],
    );
    return id;
  },
  findByPath(db: Db, path: string): DatasetDetailRow | undefined {
    return db.get<DatasetDetailRow>('SELECT * FROM datasets WHERE path = ? AND deleted_at IS NULL', [path]);
  },
  get(db: Db, id: string): DatasetDetailRow | undefined {
    return db.get<DatasetDetailRow>('SELECT * FROM datasets WHERE id = ? AND deleted_at IS NULL', [id]);
  },
  list(db: Db): DatasetDetailRow[] {
    return db.all<DatasetDetailRow>('SELECT * FROM datasets WHERE deleted_at IS NULL ORDER BY created_at DESC');
  },
  updateProfile(db: Db, id: string, profileJson: string, validationJson: string, sampleCount: number): void {
    db.run('UPDATE datasets SET profile_json=?, validation_json=?, sample_count=?, updated_at=? WHERE id=?', [
      profileJson,
      validationJson,
      sampleCount,
      now(),
      id,
    ]);
  },
  softDelete(db: Db, id: string): void {
    db.run('UPDATE datasets SET deleted_at=?, updated_at=? WHERE id=?', [now(), now(), id]);
  },
};

export interface DatasetVersionRow {
  id: string;
  dataset_id: string;
  version: number;
  path: string;
  train_path: string | null;
  val_path: string | null;
  split_ratio: number;
  sample_count: number;
  train_count: number;
  val_count: number;
  token_stats_json: string | null;
  checksum: string | null;
  operations_json: string | null;
  created_at: string;
}

export const datasetVersionRepo = {
  nextVersion(db: Db, datasetId: string): number {
    const row = db.get<{ v: number | null }>('SELECT MAX(version) AS v FROM dataset_versions WHERE dataset_id = ?', [datasetId]);
    return Number(row?.v ?? 0) + 1;
  },
  create(
    db: Db,
    input: {
      datasetId: string;
      path: string;
      trainPath: string | null;
      valPath: string | null;
      splitRatio: number;
      sampleCount: number;
      trainCount: number;
      valCount: number;
      checksum: string | null;
      operations: unknown;
    },
  ): DatasetVersionRow {
    const version = datasetVersionRepo.nextVersion(db, input.datasetId);
    const id = newId('dsv');
    db.run(
      `INSERT INTO dataset_versions (id, dataset_id, version, path, train_path, val_path, split_ratio, sample_count, train_count, val_count, checksum, operations_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.datasetId,
        version,
        input.path,
        input.trainPath,
        input.valPath,
        input.splitRatio,
        input.sampleCount,
        input.trainCount,
        input.valCount,
        input.checksum,
        JSON.stringify(input.operations),
        now(),
      ],
    );
    const row = db.get<DatasetVersionRow>('SELECT * FROM dataset_versions WHERE id = ?', [id]);
    if (!row) throw new Error('数据集版本写入后读取失败');
    return row;
  },
  list(db: Db, datasetId: string): DatasetVersionRow[] {
    return db.all<DatasetVersionRow>('SELECT * FROM dataset_versions WHERE dataset_id = ? ORDER BY version DESC', [datasetId]);
  },
  updateTokenStats(db: Db, id: string, json: string): void {
    db.run('UPDATE dataset_versions SET token_stats_json = ? WHERE id = ?', [json, id]);
  },
  get(db: Db, id: string): DatasetVersionRow | undefined {
    return db.get<DatasetVersionRow>('SELECT * FROM dataset_versions WHERE id = ?', [id]);
  },
};

/* ------------------------------- task helpers -------------------------------- */

export const taskWriteRepo = {
  create(
    db: Db,
    input: {
      projectId: string | null;
      environmentId: string;
      runtimeId: string;
      configId: string | null;
      modelId: string | null;
      datasetVersionId: string | null;
      logPath: string;
      totalSteps: number;
    },
  ): string {
    const id = newId('tsk');
    db.run(
      `INSERT INTO training_tasks (id, project_id, environment_id, runtime_id, config_id, model_id, dataset_version_id,
        state, current_step, total_steps, log_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'CREATED', 0, ?, ?, ?, ?)`,
      [
        id,
        input.projectId,
        input.environmentId,
        input.runtimeId,
        input.configId,
        input.modelId,
        input.datasetVersionId,
        input.totalSteps,
        input.logPath,
        now(),
        now(),
      ],
    );
    return id;
  },
  setState(db: Db, id: string, state: string, extra: { exitCode?: number | null; errorCode?: string | null; errorMessage?: string | null; pid?: number | null } = {}): void {
    const sets = ['state = ?', 'updated_at = ?'];
    const params: (string | number | null)[] = [state, now()];
    if (extra.pid !== undefined) {
      sets.push('pid = ?');
      params.push(extra.pid);
    }
    if (extra.exitCode !== undefined) {
      sets.push('exit_code = ?');
      params.push(extra.exitCode);
    }
    if (extra.errorCode !== undefined) {
      sets.push('error_code = ?');
      params.push(extra.errorCode);
    }
    if (extra.errorMessage !== undefined) {
      sets.push('error_message = ?');
      params.push(extra.errorMessage);
    }
    if (state === 'RUNNING') {
      sets.push('started_at = ?');
      params.push(now());
    }
    if (state === 'QUEUED' || state === 'RUNNING') {
      // 重新运行时清掉上一轮的失败信息，避免历史错误码误导
      sets.push('error_code = NULL', 'error_message = NULL');
    }
    if (state === 'COMPLETED' || state === 'FAILED' || state === 'CANCELLED') {
      sets.push('finished_at = ?');
      params.push(now());
    }
    params.push(id);
    db.run(`UPDATE training_tasks SET ${sets.join(', ')} WHERE id = ?`, params);
  },
  progress(db: Db, id: string, step: number, totalSteps?: number): void {
    if (totalSteps && totalSteps > 0) {
      db.run('UPDATE training_tasks SET current_step = ?, total_steps = ?, updated_at = ? WHERE id = ?', [step, totalSteps, now(), id]);
    } else {
      db.run('UPDATE training_tasks SET current_step = ?, updated_at = ? WHERE id = ?', [step, now(), id]);
    }
  },
  insertMetric(
    db: Db,
    id: string,
    m: { step: number; loss?: number | null; lr?: number | null; epoch?: number | null; gpuUtil?: number | null; gpuMem?: number | null; evalLoss?: number | null },
  ): void {
    db.run(
      `INSERT INTO training_metrics (task_id, step, epoch, loss, eval_loss, lr, speed, gpu_util, gpu_mem_mb, ts)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
       ON CONFLICT(task_id, step) DO UPDATE SET
         loss = COALESCE(excluded.loss, training_metrics.loss),
         eval_loss = COALESCE(excluded.eval_loss, training_metrics.eval_loss),
         lr = COALESCE(excluded.lr, training_metrics.lr),
         epoch = COALESCE(excluded.epoch, training_metrics.epoch),
         gpu_util = COALESCE(excluded.gpu_util, training_metrics.gpu_util),
         gpu_mem_mb = COALESCE(excluded.gpu_mem_mb, training_metrics.gpu_mem_mb)`,
      [id, m.step, m.epoch ?? null, m.loss ?? null, m.evalLoss ?? null, m.lr ?? null, m.gpuUtil ?? null, m.gpuMem ?? null, now()],
    );
  },
  metrics(db: Db, id: string, limit = 2000): MetricRow[] {
    return db.all<MetricRow>(
      `SELECT step, loss, eval_loss, lr, epoch, gpu_util, gpu_mem_mb FROM training_metrics WHERE task_id = ? ORDER BY step ASC LIMIT ?`,
      [id, limit],
    );
  },
  insertCheckpoint(db: Db, id: string, c: { path: string; step: number; kind: string; resumable: boolean; sizeBytes?: number | null }): void {
    db.run(
      `INSERT OR IGNORE INTO checkpoints (id, task_id, step, path, size_bytes, kind, resumable, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [newId('ckpt'), id, c.step, c.path, c.sizeBytes ?? null, c.kind, c.resumable ? 1 : 0, now()],
    );
  },
  checkpoints(db: Db, id: string): { id: string; step: number; path: string; size_bytes: number | null; kind: string; resumable: number }[] {
    return db.all('SELECT id, step, path, size_bytes, kind, resumable FROM checkpoints WHERE task_id = ? ORDER BY step DESC', [id]);
  },
};

export const configRepo = {
  create(
    db: Db,
    input: { method: string; engine: string; preset: string; base: unknown; lora: unknown; quant: unknown; fingerprint: string },
  ): string {
    const id = newId('cfg');
    db.run(
      `INSERT INTO training_configs (id, method, engine, preset, base_json, lora_json, quant_json, fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.method,
        input.engine,
        input.preset,
        JSON.stringify(input.base),
        input.lora ? JSON.stringify(input.lora) : null,
        input.quant ? JSON.stringify(input.quant) : null,
        input.fingerprint,
        now(),
      ],
    );
    return id;
  },
  get(db: Db, id: string): { base_json: string; lora_json: string | null; quant_json: string | null; method: string; engine: string; preset: string } | undefined {
    return db.get(
      'SELECT base_json, lora_json, quant_json, method, engine, preset FROM training_configs WHERE id = ?',
      [id],
    );
  },
};

/* ------------------------------ experiments --------------------------------- */

export interface ExperimentRow {
  id: string;
  task_id: string;
  config_id: string | null;
  environment_snapshot_json: string | null;
  dataset_version_id: string | null;
  model_id: string | null;
  final_loss: number | null;
  best_eval_loss: number | null;
  notes: string | null;
  created_at: string;
}

export const experimentRepo = {
  create(
    db: Db,
    input: {
      taskId: string;
      configId: string | null;
      snapshot: unknown;
      datasetVersionId: string | null;
      modelId: string | null;
      finalLoss: number | null;
      bestEvalLoss: number | null;
      notes?: string;
    },
  ): string {
    const existing = db.get<{ id: string }>('SELECT id FROM experiment_records WHERE task_id = ?', [input.taskId]);
    if (existing) return existing.id;
    const id = newId('exp');
    db.run(
      `INSERT INTO experiment_records (id, task_id, config_id, environment_snapshot_json, dataset_version_id, model_id, final_loss, best_eval_loss, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.taskId,
        input.configId,
        JSON.stringify(input.snapshot),
        input.datasetVersionId,
        input.modelId,
        input.finalLoss,
        input.bestEvalLoss,
        input.notes ?? null,
        now(),
      ],
    );
    return id;
  },
  list(db: Db, limit = 100): ExperimentRow[] {
    return db.all<ExperimentRow>('SELECT * FROM experiment_records ORDER BY created_at DESC LIMIT ?', [limit]);
  },
  getByTask(db: Db, taskId: string): ExperimentRow | undefined {
    return db.get<ExperimentRow>('SELECT * FROM experiment_records WHERE task_id = ?', [taskId]);
  },
};

/* ------------------------------- evaluations --------------------------------- */

export interface EvaluationRow {
  id: string;
  task_id: string | null;
  model_id: string | null;
  environment_id: string | null;
  runtime_id: string | null;
  dataset_version_id: string | null;
  state: string;
  adapter_path: string | null;
  eval_path: string | null;
  options_json: string;
  results_json: string | null;
  log_path: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

export const evalRepo = {
  create(
    db: Db,
    input: {
      taskId: string | null;
      modelId: string | null;
      environmentId: string;
      runtimeId: string;
      datasetVersionId: string | null;
      adapterPath: string | null;
      evalPath: string;
      options: unknown;
      logPath: string;
    },
  ): string {
    const id = newId('evl');
    db.run(
      `INSERT INTO evaluations (id, task_id, model_id, environment_id, runtime_id, dataset_version_id,
        state, adapter_path, eval_path, options_json, log_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'CREATED', ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.taskId,
        input.modelId,
        input.environmentId,
        input.runtimeId,
        input.datasetVersionId,
        input.adapterPath,
        input.evalPath,
        JSON.stringify(input.options),
        input.logPath,
        now(),
        now(),
      ],
    );
    return id;
  },
  get(db: Db, id: string): EvaluationRow | undefined {
    return db.get<EvaluationRow>('SELECT * FROM evaluations WHERE id = ?', [id]);
  },
  list(db: Db, limit = 100): EvaluationRow[] {
    return db.all<EvaluationRow>('SELECT * FROM evaluations ORDER BY created_at DESC LIMIT ?', [limit]);
  },
  byState(db: Db, states: EvaluationState[]): EvaluationRow[] {
    if (states.length === 0) return [];
    const placeholders = states.map(() => '?').join(',');
    return db.all<EvaluationRow>(`SELECT * FROM evaluations WHERE state IN (${placeholders})`, states);
  },
  setState(db: Db, id: string, state: EvaluationState, extra: { errorCode?: string | null; errorMessage?: string | null } = {}): void {
    const sets = ['state = ?', 'updated_at = ?'];
    const params: (string | null)[] = [state, now()];
    if (extra.errorCode !== undefined) {
      sets.push('error_code = ?');
      params.push(extra.errorCode);
    }
    if (extra.errorMessage !== undefined) {
      sets.push('error_message = ?');
      params.push(extra.errorMessage);
    }
    if (state === 'RUNNING') {
      sets.push('started_at = ?', 'error_code = NULL', 'error_message = NULL');
      params.push(now());
    }
    if (state === 'COMPLETED' || state === 'FAILED' || state === 'CANCELLED' || state === 'INTERRUPTED') {
      sets.push('finished_at = ?');
      params.push(now());
    }
    params.push(id);
    db.run(`UPDATE evaluations SET ${sets.join(', ')} WHERE id = ?`, params);
  },
  setResults(db: Db, id: string, json: string): void {
    db.run('UPDATE evaluations SET results_json = ?, updated_at = ? WHERE id = ?', [json, now(), id]);
  },
};
