import fs from 'node:fs';
import path from 'node:path';
import { FtError } from '@ft/protocol';
import type { EventBus } from '../events/bus.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { AppPaths } from '../util/paths.js';
import { safeJoin } from '../util/paths.js';
import { killTree } from '../util/exec.js';
import type { Db } from '../store/driver.js';
import { environmentRepo, modelRepo } from '../store/repos.js';
import { createLogger } from '../logger.js';
import { newId } from '../util/ids.js';
import type { ModelService } from '../datasets/service.js';

const log = createLogger('compare');

export type CompareState = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export interface CompareAnswer {
  variant: string;
  index: number;
  prompt: string;
  system?: string | null;
  answer: string;
  newTokens: number;
  elapsedSeconds: number;
  tokensPerSecond: number;
  error?: string;
}

export interface CompareJob {
  id: string;
  state: CompareState;
  stage: string;
  progress: number;
  baseModelId: string;
  baseName: string;
  adapterModelId: string | null;
  adapterName: string | null;
  environmentId: string;
  runtimeId: string;
  prompts: string[];
  options: Record<string, unknown>;
  resultPath: string;
  logPath: string;
  answers: CompareAnswer[];
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface CreateCompareInput {
  baseModelId: string;
  adapterModelId?: string;
  environmentId?: string;
  prompts: (string | { user: string; system?: string })[];
  maxNewTokens?: number;
  temperature?: number;
  topP?: number;
  repetitionPenalty?: number;
  template?: 'auto' | 'alpaca';
}

const TERMINAL: CompareState[] = ['COMPLETED', 'FAILED', 'CANCELLED'];
const MAX_PROMPTS = 8;

/**
 * 自定义 Prompt 回答对比：同一组 Prompt 依次跑基座与 adapter。
 *
 * 与合并一样起独立进程：模型加载与生成会占用数 GB 内存，
 * 放进常驻 Worker 会与训练/评估互相拖累，失败时也难定位。
 */
export class CompareManager {
  private readonly jobs = new Map<string, CompareJob>();
  private readonly running = new Map<string, { child: import('node:child_process').ChildProcess; log: fs.WriteStream }>();

  constructor(
    private readonly db: Db,
    private readonly providers: ProviderRegistry,
    private readonly bus: EventBus,
    private readonly paths: AppPaths,
    private readonly workerDir: string,
    private readonly models: ModelService,
  ) {}

  list(): CompareJob[] {
    return [...this.jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): CompareJob {
    const job = this.jobs.get(id);
    if (!job) throw new FtError('FT_E9002', `对比任务不存在: ${id}`);
    return job;
  }

  async create(input: CreateCompareInput): Promise<CompareJob> {
    const prompts = normalizePrompts(input.prompts);
    const base = modelRepo.get(this.db, input.baseModelId);
    if (!base) throw new FtError('FT_E4001', `基座模型不存在: ${input.baseModelId}`);
    const baseDetail = this.models.get(input.baseModelId);
    if (baseDetail.kind === 'lora_adapter') {
      throw new FtError('FT_E4001', '基座不能是 adapter', '请选择完整模型作为基座，adapter 单独指定');
    }

    let adapter: ReturnType<typeof modelRepo.get> | undefined;
    if (input.adapterModelId) {
      adapter = modelRepo.get(this.db, input.adapterModelId);
      if (!adapter) throw new FtError('FT_E4001', `adapter 模型不存在: ${input.adapterModelId}`);
      if (adapter.kind !== 'lora_adapter') {
        throw new FtError('FT_E4001', `所选模型不是 LoRA adapter（${adapter.kind}）`);
      }
    }

    const env = this.resolveEnvironment(input.environmentId);
    const provider = this.providers.requireOrRestore(env.runtime_id);

    const id = newId('cmp');
    const dir = safeJoin(this.paths.dataDir, 'comparisons', id);
    fs.mkdirSync(dir, { recursive: true });

    const job: CompareJob = {
      id,
      state: 'QUEUED',
      stage: 'queued',
      progress: 0,
      baseModelId: base.id,
      baseName: base.name,
      adapterModelId: adapter?.id ?? null,
      adapterName: adapter?.name ?? null,
      environmentId: env.id,
      runtimeId: env.runtime_id,
      prompts: prompts.map((p) => p.user),
      options: {
        maxNewTokens: input.maxNewTokens ?? 128,
        temperature: input.temperature ?? 0,
        topP: input.topP ?? 0.95,
        repetitionPenalty: input.repetitionPenalty ?? 1.0,
        template: input.template ?? 'auto',
      },
      resultPath: safeJoin(dir, 'result.json'),
      logPath: safeJoin(this.paths.logsDir, `compare-${id}.log`),
      answers: [],
      errorCode: null,
      errorMessage: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
    };
    this.jobs.set(id, job);
    this.bus.emit('compare_state', { compareId: id, state: job.state }, id);

    try {
      await this.launch(job, provider, env.root_path, base.path, adapter?.path ?? null, prompts);
    } catch (e) {
      this.fail(job, 'FT_E5003', (e as Error).message);
      throw e;
    }
    return job;
  }

  async cancel(id: string): Promise<CompareJob> {
    const job = this.get(id);
    if (TERMINAL.includes(job.state)) return job;
    const run = this.running.get(id);
    if (run?.child.pid) killTree(run.child.pid);
    this.finish(job, 'CANCELLED');
    return job;
  }

  /* ------------------------------- internals ------------------------------ */

  private async launch(
    job: CompareJob,
    provider: ReturnType<ProviderRegistry['requireOrRestore']>,
    envRoot: string,
    baseHost: string,
    adapterHost: string | null,
    prompts: { user: string; system?: string }[],
  ): Promise<void> {
    const python = provider.venvPython(envRoot);
    const scriptHost = path.join(this.workerDir, 'ftstudio_worker', 'compare_runner.py');
    if (!fs.existsSync(scriptHost)) throw new FtError('FT_E5003', `找不到对比脚本: ${scriptHost}`);

    const baseRuntime = provider.toRuntimePath(baseHost);
    if (!baseRuntime) throw new FtError('FT_E1203', `基座路径无法映射到运行时: ${baseHost}`);
    const adapterRuntime = adapterHost ? provider.toRuntimePath(adapterHost) : null;
    if (adapterHost && !adapterRuntime) throw new FtError('FT_E1203', `adapter 路径无法映射到运行时: ${adapterHost}`);
    const scriptRuntime = provider.toRuntimePath(scriptHost);
    if (!scriptRuntime) throw new FtError('FT_E1203', `脚本路径无法映射: ${scriptHost}`);
    const resultRuntime = provider.toRuntimePath(job.resultPath);
    if (!resultRuntime) throw new FtError('FT_E1203', `结果路径无法映射: ${job.resultPath}`);

    const configHost = safeJoin(path.dirname(job.resultPath), 'compare_config.json');
    fs.writeFileSync(
      configHost,
      JSON.stringify(
        {
          base_model: baseRuntime,
          adapter: adapterRuntime,
          result_path: resultRuntime,
          prompts,
          max_new_tokens: job.options.maxNewTokens,
          temperature: job.options.temperature,
          top_p: job.options.topP,
          repetition_penalty: job.options.repetitionPenalty,
          template: job.options.template,
          dtype: 'bfloat16',
        },
        null,
        2,
      ),
      'utf8',
    );
    const configRuntime = provider.toRuntimePath(configHost);
    if (!configRuntime) throw new FtError('FT_E1203', `配置路径无法映射: ${configHost}`);

    const logStream = fs.createWriteStream(job.logPath, { flags: 'a' });
    const child = provider.spawn({
      command: python,
      args: [scriptRuntime, configRuntime],
      cwd: path.dirname(job.resultPath),
      env: { PYTHONUNBUFFERED: '1' },
    });

    this.running.set(job.id, { child, log: logStream });
    job.state = 'RUNNING';
    job.startedAt = new Date().toISOString();
    job.stage = 'starting';
    this.bus.emit('compare_state', { compareId: job.id, state: job.state }, job.id);

    let buffered = '';
    let sawDone = false;
    let failure: { code: string; message: string } | null = null;

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      logStream.write(text);
      buffered += text;
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('[FT-CMP] ')) continue;
        try {
          const evt = JSON.parse(trimmed.slice('[FT-CMP] '.length)) as {
            stage: string;
            code?: string;
            message?: string;
            detail?: string;
            variant?: string;
            index?: number;
          };
          job.stage = evt.stage;
          job.progress = compareStageProgress(evt.stage, evt.variant);
          if (evt.stage === 'done') sawDone = true;
          if (evt.stage === 'failed') failure = { code: evt.code ?? 'FT_E5001', message: evt.message ?? '对比失败' };
          this.bus.emit('compare_progress', { compareId: job.id, ...evt }, job.id);
        } catch {
          // 非协议行已写入日志
        }
      }
    });
    child.stderr?.on('data', (c: Buffer) => logStream.write(c));

    child.on('error', (err) => {
      logStream.end();
      this.running.delete(job.id);
      this.fail(job, 'FT_E5003', `对比进程启动失败: ${err.message}`);
    });

    child.on('close', (code, signal) => {
      logStream.end();
      this.running.delete(job.id);
      if (TERMINAL.includes(job.state)) return;
      if (failure) return this.fail(job, failure.code, failure.message);
      if (!sawDone || code !== 0) {
        return this.fail(job, 'FT_E5003', `对比进程异常退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`);
      }
      this.complete(job);
    });
  }

  private complete(job: CompareJob): void {
    try {
      const raw = JSON.parse(fs.readFileSync(job.resultPath, 'utf8')) as {
        results?: CompareAnswer[];
      };
      job.answers = raw.results ?? [];
      if (job.answers.length === 0) throw new Error('结果为空');
    } catch (e) {
      this.fail(job, 'FT_E2004', `结果文件不可读: ${(e as Error).message}`);
      return;
    }
    this.finish(job, 'COMPLETED');
    log.info('comparison completed', { compareId: job.id, answers: job.answers.length });
  }

  private fail(job: CompareJob, code: string, message: string): void {
    if (TERMINAL.includes(job.state)) return;
    job.errorCode = code;
    job.errorMessage = message;
    this.finish(job, 'FAILED');
    log.warn('comparison failed', { compareId: job.id, code, message });
  }

  private finish(job: CompareJob, state: CompareState): void {
    job.state = state;
    job.finishedAt = new Date().toISOString();
    this.bus.emit('compare_state', { compareId: job.id, state, errorCode: job.errorCode }, job.id);
  }

  private resolveEnvironment(environmentId?: string) {
    if (environmentId) {
      const env = environmentRepo.get(this.db, environmentId);
      if (!env) throw new FtError('FT_E1103', `环境不存在: ${environmentId}`);
      if (env.status !== 'ready') throw new FtError('FT_E1103', `环境状态不是 ready: ${env.status}`);
      return env;
    }
    const ready = environmentRepo.list(this.db).filter((e) => e.status === 'ready');
    if (ready.length === 0) throw new FtError('FT_E1101', '没有可用环境，无法执行对比');
    return ready[0]!;
  }
}

export function normalizePrompts(input: (string | { user: string; system?: string })[]): { user: string; system?: string }[] {
  if (!Array.isArray(input) || input.length === 0) throw new FtError('FT_E2002', '至少填写一个 Prompt');
  const items = input
    .map((p) => (typeof p === 'string' ? { user: p.trim() } : { user: (p.user ?? '').trim(), system: p.system?.trim() }))
    .filter((p) => p.user.length > 0);
  if (items.length === 0) throw new FtError('FT_E2002', 'Prompt 不能为空');
  if (items.length > MAX_PROMPTS) throw new FtError('FT_E2002', `一次最多 ${MAX_PROMPTS} 个 Prompt`);
  return items;
}

export function compareStageProgress(stage: string, variant?: string): number {
  switch (stage) {
    case 'start':
      return 5;
    case 'tokenizer_loaded':
      return 12;
    case 'base_loaded':
      return 30;
    case 'generated':
      return variant === 'adapter' ? 85 : 55;
    case 'adapter_loaded':
      return 65;
    case 'done':
      return 100;
    default:
      return 0;
  }
}
