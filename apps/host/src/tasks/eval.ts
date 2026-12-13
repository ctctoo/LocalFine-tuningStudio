import fs from 'node:fs';
import path from 'node:path';
import type {
  EvalGeneration,
  EvalSampleResult,
  EvalVariantResult,
  EvaluationDTO,
  EvaluationOptions,
  EvaluationResults,
  EvaluationState,
} from '@ft/protocol';
import { FtError } from '@ft/protocol';
import type { Db } from '../store/driver.js';
import {
  datasetRepo,
  datasetVersionRepo,
  environmentRepo,
  evalRepo,
  modelRepo,
  taskRepo,
  type EvaluationRow,
} from '../store/repos.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { WorkerSupervisor } from '../ipc/supervisor.js';
import type { EventBus } from '../events/bus.js';
import type { AppPaths } from '../util/paths.js';
import { safeJoin } from '../util/paths.js';
import { createLogger } from '../logger.js';

const log = createLogger('evals');

export interface CreateEvalInput {
  /** 从已完成的训练任务派生：模型 / 环境 / adapter / 验证集 */
  taskId?: string;
  modelId?: string;
  environmentId?: string;
  datasetId?: string;
  /** 已导入的 lora_adapter 模型作为 adapter（与 taskId 二选一） */
  adapterModelId?: string;
  maxLen?: number;
  genCount?: number;
  compareBase?: boolean;
}

export interface EvalDetail {
  evaluation: EvaluationDTO;
  logTail: string[];
}

/**
 * 批量评估编排：状态与结果在 Core，执行在 Worker（tools/batch_eval.py）。
 * 与训练共用同一个 Worker 监督者，因此训练运行中不允许发起评估（GPU 独占）。
 */
export class EvalManager {
  private readonly unsubscribe: () => void;

  constructor(
    private readonly db: Db,
    private readonly providers: ProviderRegistry,
    private readonly supervisor: WorkerSupervisor,
    private readonly bus: EventBus,
    private readonly paths: AppPaths,
    private readonly workerDir: string,
  ) {
    this.unsubscribe = this.bus.subscribe((envelope) => this.onEvent(envelope.event, envelope.payload, envelope.task_id));
  }

  dispose(): void {
    this.unsubscribe();
  }

  list(): EvaluationDTO[] {
    return evalRepo.list(this.db).map((row) => this.toDTO(row));
  }

  detail(id: string): EvalDetail {
    const row = this.requireRow(id);
    return { evaluation: this.toDTO(row), logTail: this.readLogTail(row.log_path, 200) };
  }

  /** 创建并启动一次评估（base vs adapter 顺序执行）。 */
  async run(input: CreateEvalInput): Promise<EvaluationDTO> {
    const resolved = this.resolve(input);
    const { provider, env } = resolved;

    const busyTasks = taskRepo.byState(this.db, ['VALIDATING', 'QUEUED', 'RUNNING', 'CHECKPOINTING']);
    if (busyTasks.length > 0) {
      throw new FtError('FT_E2001', '有训练任务正在运行，不能同时评估', '训练与评估共用 GPU 与 Worker，请等训练结束或先停止');
    }
    const busyEvals = evalRepo.byState(this.db, ['RUNNING']);
    if (busyEvals.length > 0) {
      throw new FtError('FT_E2001', '已有评估在运行', '请等当前评估结束或先停止');
    }

    const options: EvaluationOptions = {
      maxLen: input.maxLen && input.maxLen > 0 ? Math.min(input.maxLen, 4096) : 128,
      genCount: input.genCount !== undefined && input.genCount >= 0 ? Math.min(input.genCount, 20) : 2,
      compareBase: input.compareBase !== false,
    };

    const evalId = evalRepo.create(this.db, {
      taskId: resolved.taskId,
      modelId: resolved.modelId,
      environmentId: env.id,
      runtimeId: env.runtime_id,
      datasetVersionId: resolved.versionId,
      adapterPath: resolved.adapterRuntime,
      evalPath: resolved.evalRuntime,
      options,
      logPath: '',
    });
    const logPath = safeJoin(this.paths.tasksDir, evalId, 'eval.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    this.db.run('UPDATE evaluations SET log_path = ? WHERE id = ?', [logPath, evalId]);

    const runs: { variant: 'base' | 'adapter'; adapter?: string }[] = [];
    if (resolved.adapterRuntime) {
      if (options.compareBase) runs.push({ variant: 'base' });
      runs.push({ variant: 'adapter', adapter: resolved.adapterRuntime });
    } else {
      runs.push({ variant: 'base' });
    }

    try {
      const pythonPath = provider.venvPython(env.root_path);
      const status = this.supervisor.getStatus();
      const readyPython = (status.ready as { python?: string } | null)?.python;
      if (status.state !== 'ready' || readyPython !== pythonPath) {
        if (status.state === 'ready') await this.supervisor.stop(5_000);
        await this.supervisor.start({
          provider,
          pythonPath,
          workerDir: provider.toRuntimePath(this.workerDir) ?? this.workerDir,
          logPath: path.join(this.paths.logsDir, `worker-${evalId}.log`),
          taskId: evalId,
        });
      }

      const accepted = await this.supervisor.request(
        'start_eval',
        {
          eval_id: evalId,
          model: resolved.modelRuntime,
          eval_file: resolved.evalRuntime,
          runs,
          max_len: options.maxLen,
          gen_count: options.genCount,
        },
        { timeoutMs: 120_000, expect: ['command_accepted'] },
      );
      const payload = accepted.payload as { payload?: { started?: boolean; error_code?: string; message?: string } };
      const inner = payload.payload ?? {};
      if (!inner.started) {
        const message = inner.message ?? 'Worker 拒绝启动评估';
        evalRepo.setState(this.db, evalId, 'FAILED', { errorCode: inner.error_code ?? 'FT-E2002', errorMessage: message });
        this.bus.emit('eval_state_changed', { evaluationId: evalId, from: 'CREATED', to: 'FAILED' }, evalId);
        throw new FtError('FT_E2002', message, inner.error_code);
      }
    } catch (e) {
      const row = evalRepo.get(this.db, evalId);
      if (row && row.state === 'CREATED') {
        evalRepo.setState(this.db, evalId, 'FAILED', { errorCode: 'FT-E5003', errorMessage: (e as Error).message });
        this.bus.emit('eval_state_changed', { evaluationId: evalId, from: 'CREATED', to: 'FAILED' }, evalId);
      }
      throw e;
    }

    evalRepo.setState(this.db, evalId, 'RUNNING');
    this.bus.emit('eval_state_changed', { evaluationId: evalId, from: 'CREATED', to: 'RUNNING' }, evalId);
    log.info('evaluation started', { evalId, runs: runs.length, model: resolved.modelRuntime });
    return this.toDTO(this.requireRow(evalId));
  }

  async stop(id: string): Promise<EvaluationDTO> {
    const row = this.requireRow(id);
    if (row.state !== 'RUNNING') {
      throw new FtError('FT_E2001', `评估当前状态为 ${row.state}，不可停止`);
    }
    await this.supervisor.request('stop_eval', { eval_id: id }, { timeoutMs: 60_000, expect: ['command_accepted'] });
    return this.toDTO(this.requireRow(id));
  }

  /** 解析输入：任务派生或显式指定，全部路径映射到训练运行时。 */
  private resolve(input: CreateEvalInput): {
    taskId: string | null;
    modelId: string;
    versionId: string | null;
    modelRuntime: string;
    evalRuntime: string;
    adapterRuntime: string | null;
    env: NonNullable<ReturnType<typeof environmentRepo.get>>;
    provider: ReturnType<ProviderRegistry['requireOrRestore']>;
  } {
    let taskId: string | null = null;
    let modelId = input.modelId ?? '';
    let environmentId = input.environmentId ?? '';
    let versionId: string | null = null;
    let adapterHost: string | null = null;
    let adapterModelPath: string | null = null;

    if (input.taskId) {
      const task = taskRepo.get(this.db, input.taskId);
      if (!task) throw new FtError('FT_E2002', `任务不存在: ${input.taskId}`);
      if (task.state !== 'COMPLETED') {
        throw new FtError('FT_E2001', `任务状态为 ${task.state}，只有已完成的任务能发起评估`);
      }
      taskId = task.id;
      modelId = task.model_id ?? '';
      environmentId = task.environment_id ?? '';
      versionId = task.dataset_version_id;
      adapterHost = safeJoin(this.paths.tasksDir, task.id, 'output', 'adapter');
      if (!fs.existsSync(adapterHost)) {
        throw new FtError('FT_E2003', '任务没有可评估的 Adapter', '训练完成后会在 output/adapter 生成权重');
      }
    } else {
      if (!modelId || !environmentId || !input.datasetId) {
        throw new FtError('FT_E2002', '需要 taskId，或 modelId + environmentId + datasetId');
      }
      const versions = datasetVersionRepo.list(this.db, input.datasetId);
      const version = versions[0];
      if (!version) throw new FtError('FT_E3001', '该数据集尚未生成训练文件', '请先在数据集页执行"生成训练文件"');
      versionId = version.id;
      if (input.adapterModelId) {
        const adapterModel = modelRepo.get(this.db, input.adapterModelId);
        if (!adapterModel) throw new FtError('FT_E4001', `Adapter 模型不存在: ${input.adapterModelId}`);
        if (adapterModel.kind !== 'lora_adapter') {
          throw new FtError('FT_E4001', `所选模型不是 LoRA Adapter（${adapterModel.kind}）`);
        }
        adapterModelPath = adapterModel.path;
      }
    }

    const env = environmentRepo.get(this.db, environmentId);
    if (!env) throw new FtError('FT_E1103', `环境不存在: ${environmentId}`);
    if (env.status !== 'ready') throw new FtError('FT_E1103', `环境状态为 ${env.status}，无法评估`);
    const provider = this.providers.requireOrRestore(env.runtime_id);

    const model = modelRepo.get(this.db, modelId);
    if (!model) throw new FtError('FT_E4001', `模型不存在: ${modelId}`);
    const modelRuntime = provider.toRuntimePath(model.path);
    if (!modelRuntime) throw new FtError('FT_E1203', `模型路径无法映射到评估运行时: ${model.path}`);

    const version = versionId ? datasetVersionRepo.get(this.db, versionId) : undefined;
    if (!version) throw new FtError('FT_E3001', '评估需要数据集版本（验证集）');
    const evalSource = version.val_path ?? version.train_path;
    if (!evalSource) throw new FtError('FT_E3001', '数据集版本没有可用的评估文件');
    const evalRuntime = provider.toRuntimePath(evalSource);
    if (!evalRuntime) throw new FtError('FT_E1203', `评估文件路径无法映射: ${evalSource}`);

    let adapterRuntime: string | null = null;
    if (adapterHost) {
      adapterRuntime = provider.toRuntimePath(adapterHost);
      if (!adapterRuntime) throw new FtError('FT_E1203', `Adapter 路径无法映射: ${adapterHost}`);
    } else if (adapterModelPath) {
      adapterRuntime = provider.toRuntimePath(adapterModelPath);
      if (!adapterRuntime) throw new FtError('FT_E1203', `Adapter 路径无法映射: ${adapterModelPath}`);
    }

    return { taskId, modelId, versionId, modelRuntime, evalRuntime, adapterRuntime, env, provider };
  }

  private requireRow(id: string): EvaluationRow {
    const row = evalRepo.get(this.db, id);
    if (!row) throw new FtError('FT_E2002', `评估不存在: ${id}`);
    return row;
  }

  private toDTO(row: EvaluationRow): EvaluationDTO {
    const model = row.model_id ? modelRepo.get(this.db, row.model_id) : undefined;
    const env = row.environment_id ? environmentRepo.get(this.db, row.environment_id) : undefined;
    const version = row.dataset_version_id ? datasetVersionRepo.get(this.db, row.dataset_version_id) : undefined;
    const dataset = version ? datasetRepo.get(this.db, version.dataset_id) : undefined;
    let options: EvaluationOptions = { maxLen: 128, genCount: 2, compareBase: true };
    let results: EvaluationResults | null = null;
    try {
      options = { ...options, ...(JSON.parse(row.options_json) as Partial<EvaluationOptions>) };
    } catch {
      /* 保留默认 */
    }
    if (row.results_json) {
      try {
        results = JSON.parse(row.results_json) as EvaluationResults;
      } catch {
        results = null;
      }
    }
    return {
      id: row.id,
      taskId: row.task_id,
      modelId: row.model_id,
      environmentId: row.environment_id,
      runtimeId: row.runtime_id,
      datasetVersionId: row.dataset_version_id,
      state: row.state as EvaluationState,
      modelName: model?.name ?? null,
      datasetName: dataset?.name ?? null,
      environmentName: env?.name ?? null,
      adapterPath: row.adapter_path,
      evalPath: row.eval_path,
      options,
      results,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    };
  }

  private onEvent(event: string, payload: unknown, taskId?: string): void {
    if (event === 'worker_exit') {
      for (const row of evalRepo.byState(this.db, ['RUNNING'])) {
        evalRepo.setState(this.db, row.id, 'INTERRUPTED', { errorCode: 'FT-E5003', errorMessage: 'Worker 退出，评估中断' });
        this.bus.emit('eval_state_changed', { evaluationId: row.id, from: 'RUNNING', to: 'INTERRUPTED' }, row.id);
      }
      return;
    }
    if (!taskId || !event.startsWith('eval_')) return;
    const row = evalRepo.get(this.db, taskId);
    if (!row) return;

    switch (event) {
      case 'eval_log': {
        const p = payload as { level?: string; message?: string; variant?: string };
        this.appendLog(row.log_path, `[${p.level ?? 'info'}]${p.variant ? `[${p.variant}]` : ''} ${p.message ?? ''}`);
        break;
      }
      case 'eval_result': {
        const p = payload as {
          variant?: string;
          samples?: number;
          full_loss?: number;
          response_loss?: number;
          response_ppl?: number;
          elapsed?: number;
          per_sample?: { index: number; instruction: string; prompt_tokens: number; answer_tokens: number; full_loss: number; response_loss: number }[];
        };
        if (p.variant !== 'base' && p.variant !== 'adapter') break;
        const variant: EvalVariantResult = {
          variant: p.variant,
          samples: p.samples ?? 0,
          fullLoss: p.full_loss ?? 0,
          responseLoss: p.response_loss ?? 0,
          responsePpl: p.response_ppl ?? 0,
          elapsed: p.elapsed ?? 0,
          perSample: (p.per_sample ?? []).map<EvalSampleResult>((s) => ({
            index: s.index,
            instruction: s.instruction,
            promptTokens: s.prompt_tokens,
            answerTokens: s.answer_tokens,
            fullLoss: s.full_loss,
            responseLoss: s.response_loss,
          })),
        };
        const results = this.readResults(row);
        results.variants = results.variants.filter((v) => v.variant !== variant.variant);
        results.variants.push(variant);
        evalRepo.setResults(this.db, row.id, JSON.stringify(results));
        break;
      }
      case 'eval_generation': {
        const p = payload as { variant?: string; index?: number; instruction?: string; generated?: string };
        if ((p.variant !== 'base' && p.variant !== 'adapter') || typeof p.index !== 'number') break;
        const gen: EvalGeneration = {
          variant: p.variant,
          index: p.index,
          instruction: p.instruction ?? '',
          generated: p.generated ?? '',
        };
        const results = this.readResults(row);
        results.generations = results.generations.filter((g) => !(g.variant === gen.variant && g.index === gen.index));
        results.generations.push(gen);
        evalRepo.setResults(this.db, row.id, JSON.stringify(results));
        break;
      }
      case 'eval_completed': {
        if (row.state === 'RUNNING') {
          evalRepo.setState(this.db, row.id, 'COMPLETED');
          this.bus.emit('eval_state_changed', { evaluationId: row.id, from: 'RUNNING', to: 'COMPLETED' }, row.id);
          log.info('evaluation completed', { evalId: row.id });
        }
        break;
      }
      case 'eval_failed': {
        const p = payload as { error_code?: string; message?: string };
        if (row.state === 'RUNNING' || row.state === 'CREATED') {
          evalRepo.setState(this.db, row.id, 'FAILED', { errorCode: p.error_code ?? 'FT-E2002', errorMessage: p.message ?? '评估失败' });
          this.bus.emit('eval_state_changed', { evaluationId: row.id, from: row.state, to: 'FAILED' }, row.id);
        }
        break;
      }
      case 'eval_cancelled': {
        if (row.state === 'RUNNING') {
          evalRepo.setState(this.db, row.id, 'CANCELLED');
          this.bus.emit('eval_state_changed', { evaluationId: row.id, from: 'RUNNING', to: 'CANCELLED' }, row.id);
        }
        break;
      }
      default:
        break;
    }
  }

  private readResults(row: EvaluationRow): EvaluationResults {
    if (row.results_json) {
      try {
        const parsed = JSON.parse(row.results_json) as Partial<EvaluationResults>;
        return { variants: parsed.variants ?? [], generations: parsed.generations ?? [] };
      } catch {
        /* 损坏时重建 */
      }
    }
    return { variants: [], generations: [] };
  }

  private appendLog(logPath: string | null, line: string): void {
    if (!logPath) return;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${line}\n`, 'utf8');
    } catch (e) {
      log.warn('append eval log failed', { error: (e as Error).message });
    }
  }

  private readLogTail(logPath: string | null, lines: number): string[] {
    if (!logPath || !fs.existsSync(logPath)) return [];
    try {
      const content = fs.readFileSync(logPath, 'utf8');
      return content.split(/\r?\n/).filter((l) => l.length > 0).slice(-lines);
    } catch {
      return [];
    }
  }
}