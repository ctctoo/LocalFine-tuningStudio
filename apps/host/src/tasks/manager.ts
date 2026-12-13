import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TaskDTO, TaskState } from '@ft/protocol';
import { FtError, canTransition } from '@ft/protocol';
import type { Db } from '../store/driver.js';
import {
  configRepo,
  datasetRepo,
  datasetVersionRepo,
  environmentRepo,
  experimentRepo,
  modelRepo,
  taskRepo,
  taskWriteRepo,
  toTaskDTO,
  type TaskRow,
} from '../store/repos.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { WorkerSupervisor } from '../ipc/supervisor.js';
import type { EventBus } from '../events/bus.js';
import type { AppPaths } from '../util/paths.js';
import { safeJoin } from '../util/paths.js';
import { createLogger } from '../logger.js';
import { describeProbe, probeArchitecture } from '../models/probe-arch.js';
import { fingerprintSource, normalizeQuant, quantForFingerprint } from './quant.js';

const log = createLogger('tasks');

export interface CreateTaskInput {
  environmentId: string;
  modelId: string;
  datasetId: string;
  method: 'lora' | 'qlora';
  base: Record<string, number | string | boolean>;
  lora: { rank: number; alpha: number; dropout: number; targetModules: string[] };
  /** 仅 qlora 使用；结构与 Web 端 quant 面板一致 */
  quant?: unknown;
  preset?: string;
  engine?: string;
}

export interface TaskDetail {
  task: TaskDTO;
  metrics: import('../store/repos.js').MetricRow[];
  checkpoints: { id: string; step: number; path: string; size_bytes: number | null; kind: string; resumable: number }[];
  logTail: string[];
}

const DEFAULT_TARGET_MODULES = ['q_proj', 'k_proj', 'v_proj', 'o_proj'];

/**
 * 任务编排：状态机在 Core，执行在 Worker，产物落盘在 runtime。
 * 路径一律经 Provider 做宿主↔runtime 转换——训练进程运行在 WSL 里，看不到 Windows 路径。
 */
export class TaskManager {
  private readonly unsubscribe: () => void;

  constructor(
    private readonly db: Db,
    private readonly providers: ProviderRegistry,
    private readonly supervisor: WorkerSupervisor,
    private readonly bus: EventBus,
    private readonly paths: AppPaths,
    /** Worker 源码目录（仓库内 worker/，不是数据目录） */
    private readonly workerDir: string,
  ) {
    this.unsubscribe = this.bus.subscribe((envelope) => this.onEvent(envelope.event, envelope.payload, envelope.task_id));
  }

  dispose(): void {
    this.unsubscribe();
  }

  list(): TaskDTO[] {
    return taskRepo.list(this.db, 100).map(toTaskDTO);
  }

  detail(id: string): TaskDetail {
    const row = taskRepo.get(this.db, id);
    if (!row) throw new FtError('FT_E2002', `任务不存在: ${id}`);
    return {
      task: toTaskDTO(row),
      metrics: taskWriteRepo.metrics(this.db, id),
      checkpoints: taskWriteRepo.checkpoints(this.db, id),
      logTail: this.readLogTail(row.log_path, 200),
    };
  }

  async create(input: CreateTaskInput): Promise<TaskDTO> {
    const env = environmentRepo.get(this.db, input.environmentId);
    if (!env) throw new FtError('FT_E1103', `环境不存在: ${input.environmentId}`);
    if (env.status !== 'ready') throw new FtError('FT_E1103', `环境状态为 ${env.status}，无法训练`);
    const provider = this.providers.get(env.runtime_id);
    if (!provider) throw new FtError('FT_E1201', `环境所属运行时不存在: ${env.runtime_id}`);

    const model = modelRepo.get(this.db, input.modelId);
    if (!model) throw new FtError('FT_E4001', `模型不存在: ${input.modelId}`);
    const modelRuntimePath = provider.toRuntimePath(model.path);
    if (!modelRuntimePath) {
      throw new FtError('FT_E1203', `模型路径无法映射到训练运行时: ${model.path}`, '模型需位于可映射的位置（如 D:\\ 或 /mnt/d）');
    }

    const versions = datasetVersionRepo.list(this.db, input.datasetId);
    const version = versions[0];
    if (!version?.train_path) {
      throw new FtError('FT_E3001', '该数据集尚未生成训练文件', '请先在数据集页执行"生成训练文件"');
    }
    const trainPath = provider.toRuntimePath(version.train_path);
    const valPath = version.val_path ? provider.toRuntimePath(version.val_path) : null;
    if (!trainPath) throw new FtError('FT_E1203', `训练文件路径无法映射: ${version.train_path}`);

    // 量化配置必须参与指纹：否则 nf4 与 fp4、double quant 开关会复用同一条 config 记录
    const quant = normalizeQuant(input.method, input.quant);

    const fingerprint = crypto
      .createHash('sha1')
      .update(
        fingerprintSource({
          modelId: input.modelId,
          datasetVersionId: version.id,
          method: input.method,
          base: input.base,
          lora: input.lora,
          quant: quantForFingerprint(quant),
        }),
      )
      .digest('hex')
      .slice(0, 16);

    const configId = configRepo.create(this.db, {
      method: input.method,
      engine: input.engine ?? 'auto',
      preset: input.preset ?? 'custom',
      base: input.base,
      lora: { ...input.lora, targetModules: input.lora.targetModules.length ? input.lora.targetModules : DEFAULT_TARGET_MODULES },
      quant,
      fingerprint,
    });

    const taskId = taskWriteRepo.create(this.db, {
      projectId: null,
      environmentId: input.environmentId,
      runtimeId: env.runtime_id,
      configId,
      modelId: input.modelId,
      datasetVersionId: version.id,
      logPath: '',
      totalSteps: 0,
    });

    const outDir = safeJoin(this.paths.tasksDir, taskId, 'output');
    fs.mkdirSync(path.dirname(outDir), { recursive: true });
    const logPath = path.join(this.paths.tasksDir, taskId, 'train.log');
    const outRuntime = provider.toRuntimePath(outDir);
    if (!outRuntime) throw new FtError('FT_E1203', `输出目录无法映射: ${outDir}`);
    await provider.mkdirp(outRuntime);

    this.db.run('UPDATE training_tasks SET log_path = ? WHERE id = ?', [logPath, taskId]);

    // 路径在启动时才落盘（避免 create 阶段就把敏感路径写进库），这里仅做完整性校验
    this.pendingPaths.set(taskId, {
      model: modelRuntimePath,
      train: trainPath,
      ...(valPath ? { val: valPath } : {}),
      output: outRuntime,
    });

    const row = taskRepo.get(this.db, taskId);
    if (!row) throw new FtError('FT_E2002', '任务写入后读取失败');
    this.emitState(row.id, 'CREATED', 'CREATED');
    return toTaskDTO(row);
  }

  private readonly pendingPaths = new Map<string, { model: string; train: string; val?: string; output: string }>();

  async start(id: string, opts: { resumeFrom?: string } = {}): Promise<TaskDTO> {
    try {
      return await this.startInner(id, opts);
    } catch (e) {
      // 启动阶段的失败必须落到 FAILED：否则任务会永远停在 VALIDATING，
      // 界面上看起来像"还在检查"，实际什么都没发生。
      const row = this.requireTask(id);
      if (row.state === 'VALIDATING' || row.state === 'QUEUED') {
        const err = e as Error & { code?: string };
        try {
          this.transition(row, 'FAILED', {
            errorCode: typeof err.code === 'string' ? err.code : 'FT_E2002',
            errorMessage: err.message,
          });
        } catch {
          // 状态机拒绝时忽略，错误本身仍向上抛
        }
      }
      throw e;
    }
  }

  private async startInner(id: string, opts: { resumeFrom?: string } = {}): Promise<TaskDTO> {
    const row = this.requireTask(id);
    // 从 CREATED 才需要进入 VALIDATING；已 QUEUED（恢复场景）直接往下走
    if (row.state === 'CREATED') this.transition(row, 'VALIDATING');

    const paths = this.pendingPaths.get(id) ?? (await this.rebuildPaths(row));
    const env = environmentRepo.get(this.db, row.environment_id ?? '');
    if (!env) throw new FtError('FT_E1103', '任务缺少环境');
    const provider = this.providers.requireOrRestore(env.runtime_id);
    const config = row.config_id ? configRepo.get(this.db, row.config_id) : undefined;
    if (!config) throw new FtError('FT_E2002', '任务缺少训练配置');

    // Worker 必须运行在训练环境里（WSL venv），否则引擎/依赖都不对
    const pythonPath = provider.venvPython(env.root_path);

    // QLoRA 前置检查：在目标环境里真的 import 一次，而不是相信几天前的依赖快照。
    // 训练进程会因此少跑几分钟再失败。
    if (config.method === 'qlora') {
      const probe = await provider.exec({
        command: pythonPath,
        args: ['-c', 'import bitsandbytes as b; print(b.__version__)'],
        timeoutMs: 30_000,
      });
      if (probe.exitCode !== 0) {
        const detail = (probe.stderr || probe.stdout || '').trim().slice(0, 200);
        throw new FtError(
          'FT_E1102',
          '所选环境未安装可用的 bitsandbytes，QLoRA 无法运行',
          detail
            ? `可在训练页点击「安装 bitsandbytes」后重试。探测输出：${detail}`
            : '可在训练页点击「安装 bitsandbytes」后重试',
        );
      }
      log.info('qlora preflight ok', { bitsandbytes: probe.stdout.trim() });
    }

    // 架构可加载性：架构名只是字符串，正则分不清「Qwen3.5 多模态统一配置（可训）」与
    // 「Llava 视觉到文本（不可训）」——两者 config 形状几乎一样。直接问 transformers，
    // 只读 config，几百毫秒，比让用户在加载权重几十秒后才看到报错要好。
    const archProbe = await probeArchitecture(provider, pythonPath, this.workerDir, paths.model);
    if (archProbe.ok && archProbe.supported === false) {
      throw new FtError(
        'FT_E4003',
        `${archProbe.configClass ?? '该模型'} 无法用 AutoModelForCausalLM 加载，当前引擎不能训练它`,
        `${describeProbe(archProbe)}${archProbe.detail ? `。${archProbe.detail}` : ''}。建议换用纯文本 CausalLM 模型`,
      );
    }
    if (!archProbe.ok) {
      log.warn('arch probe inconclusive, continue', { taskId: id, reason: archProbe.reason });
    } else {
      log.info('arch probe ok', { taskId: id, causalClass: archProbe.causalClass });
    }

    const status = this.supervisor.getStatus();
    const readyPython = (status.ready as { python?: string } | null)?.python;
    if (status.state !== 'ready' || readyPython !== pythonPath) {
      if (status.state === 'ready') await this.supervisor.stop(5_000);
      await this.supervisor.start({
        provider,
        pythonPath,
        workerDir: provider.toRuntimePath(this.workerDir) ?? this.workerDir,
        logPath: path.join(this.paths.logsDir, `worker-${id}.log`),
        taskId: id,
      });
    }

    if (row.state !== 'QUEUED') this.transition(row, 'QUEUED');
    const base = JSON.parse(config.base_json) as Record<string, number | string | boolean>;
    const lora = config.lora_json ? (JSON.parse(config.lora_json) as Record<string, unknown>) : null;
    const quant = config.quant_json ? (JSON.parse(config.quant_json) as Record<string, unknown>) : null;
    if (config.method === 'qlora' && !quant) {
      throw new FtError('FT_E2002', '任务标记为 QLoRA，但配置里没有量化参数', '请重新创建训练任务');
    }

    const accepted = await this.supervisor.request(
      'start_task',
      {
        task_id: id,
        engine: config.engine === 'auto' ? undefined : config.engine,
        config: { method: config.method, base, lora, ...(quant ? { quant } : {}) },
        paths,
        ...(opts.resumeFrom ? { resume_from: opts.resumeFrom } : {}),
      },
      { timeoutMs: 120_000, expect: ['command_accepted'] },
    );

    const payload = accepted.payload as { of?: string; payload?: { started?: boolean; engine?: string; total_steps?: number; error_code?: string; message?: string } };
    const inner = payload.payload ?? {};
    if (!inner.started) {
      const errCode = inner.error_code ?? 'FT-E2002';
      this.transition(row, 'FAILED', { errorCode: errCode, errorMessage: inner.message ?? 'Worker 拒绝启动训练' });
      throw new FtError('FT_E2002', inner.message ?? 'Worker 拒绝启动训练', errCode);
    }

    this.db.run('UPDATE training_tasks SET total_steps = ?, pid = ? WHERE id = ?', [
      inner.total_steps ?? 0,
      this.supervisor.getStatus().pid,
      id,
    ]);
    this.transition(row, 'RUNNING');
    return toTaskDTO(this.requireTask(id));
  }

  async stop(id: string, mode: 'checkpoint' | 'abort' = 'checkpoint'): Promise<TaskDTO> {
    const row = this.requireTask(id);
    if (row.state !== 'RUNNING' && row.state !== 'CHECKPOINTING') {
      throw new FtError('FT_E2001', `任务当前状态为 ${row.state}，不可停止`);
    }
    await this.supervisor.request('stop_task', { task_id: id, mode }, { timeoutMs: 60_000, expect: ['command_accepted'] });
    return toTaskDTO(this.requireTask(id));
  }

  async resume(id: string): Promise<TaskDTO> {
    const row = this.requireTask(id);
    if (row.state !== 'FAILED' && row.state !== 'CANCELLED' && row.state !== 'INTERRUPTED') {
      throw new FtError('FT_E2001', `任务当前状态为 ${row.state}，不可恢复`);
    }
    // 取最新的**可恢复**检查点：最后保存的那个可能是被打断写了一半的
    const latest = taskWriteRepo.checkpoints(this.db, id).find((c) => c.resumable === 1);
    this.transition(row, 'QUEUED');
    if (latest && latest.resumable) {
      log.info('resume from checkpoint', { task: id, step: latest.step, path: latest.path });
      return this.start(id, { resumeFrom: latest.path });
    }
    return this.start(id);
  }

  private async rebuildPaths(row: TaskRow): Promise<{ model: string; train: string; val?: string; output: string }> {
    const provider = this.providers.requireOrRestore(row.runtime_id ?? '');
    const model = modelRepo.get(this.db, row.model_id ?? '');
    if (!model) throw new FtError('FT_E4001', '任务引用的模型已不存在');
    const modelPath = provider.toRuntimePath(model.path);
    if (!modelPath) throw new FtError('FT_E1203', '模型路径无法映射');
    const version = row.dataset_version_id ? datasetVersionRepo.get(this.db, row.dataset_version_id) : undefined;
    if (!version?.train_path) throw new FtError('FT_E3001', '任务引用的数据集版本丢失');
    const trainPath = provider.toRuntimePath(version.train_path);
    const valPath = version.val_path ? provider.toRuntimePath(version.val_path) : null;
    if (!trainPath) throw new FtError('FT_E1203', '训练文件路径无法映射');
    const outRuntime = provider.toRuntimePath(safeJoin(this.paths.tasksDir, row.id, 'output'));
    if (!outRuntime) throw new FtError('FT_E1203', '输出目录无法映射');
    return { model: modelPath, train: trainPath, ...(valPath ? { val: valPath } : {}), output: outRuntime };
  }

  private requireTask(id: string): TaskRow {
    const row = taskRepo.get(this.db, id);
    if (!row) throw new FtError('FT_E2002', `任务不存在: ${id}`);
    return row;
  }

  /** 状态变更统一走这里，非法跃迁直接拒绝（FT-E2001）。 */
  private transition(row: TaskRow, to: TaskState, extra: { errorCode?: string; errorMessage?: string; exitCode?: number } = {}): void {
    const from = row.state as TaskState;
    if (from === to) return;
    if (!canTransition(from, to)) {
      throw new FtError('FT_E2001', `非法任务状态跃迁: ${from} -> ${to}`);
    }
    taskWriteRepo.setState(this.db, row.id, to, {
      ...(extra.errorCode !== undefined ? { errorCode: extra.errorCode } : {}),
      ...(extra.errorMessage !== undefined ? { errorMessage: extra.errorMessage } : {}),
      ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
    });
    row.state = to;
    this.bus.emit('task_state_changed', { taskId: row.id, from, to, ...extra }, row.id);
  }

  private emitState(taskId: string, from: string, to: string): void {
    this.bus.emit('task_state_changed', { taskId, from, to }, taskId);
  }

  private onEvent(event: string, payload: unknown, taskId?: string): void {
    if (!taskId) return;
    const row = taskRepo.get(this.db, taskId);
    if (!row) return;

    switch (event) {
      case 'training_progress': {
        const p = payload as {
          step?: number;
          total_steps?: number;
          loss?: number;
          eval_loss?: number;
          lr?: number;
          epoch?: number;
          gpu_mem_mb?: number;
          gpu_util?: number;
        };
        if (
          typeof p.step === 'number' &&
          p.step > 0 &&
          (typeof p.loss === 'number' || typeof p.eval_loss === 'number')
        ) {
          taskWriteRepo.insertMetric(this.db, taskId, {
            step: p.step,
            loss: typeof p.loss === 'number' ? p.loss : null,
            evalLoss: typeof p.eval_loss === 'number' ? p.eval_loss : null,
            lr: typeof p.lr === 'number' ? p.lr : null,
            epoch: typeof p.epoch === 'number' ? p.epoch : null,
            gpuUtil: typeof p.gpu_util === 'number' ? p.gpu_util : null,
            gpuMem: typeof p.gpu_mem_mb === 'number' ? p.gpu_mem_mb : null,
          });
          taskWriteRepo.progress(this.db, taskId, p.step, p.total_steps);
        }
        break;
      }
      case 'training_log': {
        const p = payload as { level?: string; message?: string; source?: string };
        this.appendLog(row.log_path, `[${p.level ?? 'info'}] ${p.message ?? ''}`);
        break;
      }
      case 'checkpoint_saved': {
        const p = payload as { path?: string; step?: number; kind?: string; resumable?: boolean; size_bytes?: number };
        if (p.path && typeof p.step === 'number') {
          taskWriteRepo.insertCheckpoint(this.db, taskId, {
            path: p.path,
            step: p.step,
            kind: p.kind ?? 'adapter',
            resumable: p.resumable !== false,
            sizeBytes: p.size_bytes ?? null,
          });
        }
        break;
      }
      case 'task_completed': {
        if (row.state === 'RUNNING' || row.state === 'CHECKPOINTING') {
          this.transition(row, 'COMPLETED');
          this.archiveExperiment(taskId);
        }
        break;
      }
      case 'task_failed': {
        const p = payload as { error_code?: string; message?: string };
        if (row.state === 'RUNNING' || row.state === 'CHECKPOINTING' || row.state === 'QUEUED') {
          this.transition(row, 'FAILED', { errorCode: p.error_code ?? 'FT-E2002', errorMessage: p.message ?? '训练失败' });
        }
        break;
      }
      case 'task_cancelled': {
        if (row.state === 'RUNNING' || row.state === 'CHECKPOINTING') this.transition(row, 'CANCELLED');
        break;
      }
      case 'worker_exit': {
        if (row.state === 'RUNNING' || row.state === 'CHECKPOINTING') {
          this.transition(row, 'INTERRUPTED', { errorCode: 'FT-E5003', errorMessage: 'Worker 退出，训练中断' });
        }
        break;
      }
      default:
        break;
    }
  }

  /**
   * 训练完成后归档实验：完整配置 + 环境快照 + 数据集版本 + 指标。
   * 基于真实落库的数据计算 final/best loss，不从事件里猜。
   */
  private archiveExperiment(taskId: string): void {
    const existing = experimentRepo.getByTask(this.db, taskId);
    if (existing) return;
    const row = this.requireTask(taskId);
    const metrics = taskWriteRepo.metrics(this.db, taskId);
    const finalLoss = [...metrics].reverse().find((m) => typeof m.loss === 'number')?.loss ?? null;
    const bestEval = metrics
      .map((m) => m.eval_loss)
      .filter((v): v is number => typeof v === 'number');
    const bestEvalLoss = bestEval.length ? Math.min(...bestEval) : null;

    const env = row.environment_id ? environmentRepo.get(this.db, row.environment_id) : undefined;
    const rp = env ? this.providers.probeOf(env.runtime_id) : null;
    const version = row.dataset_version_id ? datasetVersionRepo.get(this.db, row.dataset_version_id) : undefined;
    const dataset = version ? datasetRepo.get(this.db, version.dataset_id) : undefined;

    const snapshot = {
      environmentId: env?.id ?? null,
      runtimeId: env?.runtime_id ?? null,
      pythonVersion: env?.python_version ?? null,
      manager: env?.manager ?? null,
      deps: env?.deps_json ? JSON.parse(env.deps_json) : {},
      gpu: rp?.gpu ?? null,
      torch: rp?.torch ?? null,
      probedAt: rp?.probedAt ?? null,
      datasetVersionId: version?.id ?? null,
      datasetChecksum: version?.checksum ?? null,
      datasetPath: dataset?.path ?? null,
      outputPath: safeJoin(this.paths.tasksDir, taskId, 'output'),
    };

    const id = experimentRepo.create(this.db, {
      taskId,
      configId: row.config_id,
      snapshot,
      datasetVersionId: version?.id ?? null,
      modelId: row.model_id,
      finalLoss,
      bestEvalLoss,
      notes: dataset ? `dataset: ${dataset.name}` : undefined,
    });
    log.info('experiment archived', { id, taskId, finalLoss, bestEvalLoss });
    this.bus.emit('experiment_created', { experimentId: id, taskId }, taskId);
  }

  private appendLog(logPath: string | null, line: string): void {
    if (!logPath) return;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${line}\n`, 'utf8');
    } catch (e) {
      log.warn('append log failed', { error: (e as Error).message });
    }
  }

  private readLogTail(logPath: string | null, lines: number): string[] {
    if (!logPath || !fs.existsSync(logPath)) return [];
    try {
      const content = fs.readFileSync(logPath, 'utf8');
      const all = content.split(/\r?\n/).filter((l) => l.length > 0);
      return all.slice(-lines);
    } catch {
      return [];
    }
  }
}
