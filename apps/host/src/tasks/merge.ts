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

const log = createLogger('merge');

export type MergeState = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export interface MergeJob {
  id: string;
  state: MergeState;
  adapterModelId: string;
  adapterName: string;
  baseModelId: string;
  baseName: string;
  environmentId: string;
  runtimeId: string;
  dtype: string;
  outputPath: string;
  logPath: string;
  stage: string;
  message: string | null;
  progress: number;
  resultModelId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  warnings: string[];
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface CreateMergeInput {
  adapterModelId: string;
  baseModelId?: string;
  environmentId?: string;
  dtype?: 'bfloat16' | 'float16' | 'float32';
}

interface RunningJob {
  child: import('node:child_process').ChildProcess | null;
  logStream: fs.WriteStream | null;
}

const TERMINAL: MergeState[] = ['COMPLETED', 'FAILED', 'CANCELLED'];

/**
 * LoRA adapter → 完整模型的合并任务管理。
 *
 * 走独立子进程而不是常驻 Worker：合并是低频、重内存的批处理，
 * 与训练/评估共用进程会互相影响，且失败时难以界定是谁把进程带走的。
 */
export class MergeManager {
  private readonly jobs = new Map<string, MergeJob>();
  private readonly running = new Map<string, RunningJob>();

  constructor(
    private readonly db: Db,
    private readonly providers: ProviderRegistry,
    private readonly bus: EventBus,
    private readonly paths: AppPaths,
    private readonly workerDir: string,
    private readonly models: ModelService,
  ) {}

  list(): MergeJob[] {
    return [...this.jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): MergeJob {
    const job = this.jobs.get(id);
    if (!job) throw new FtError('FT_E9002', `合并任务不存在: ${id}`);
    return job;
  }

  /** 启动合并。返回时任务已进入 RUNNING 或已失败，不会静默挂起。 */
  async create(input: CreateMergeInput): Promise<MergeJob> {
    const adapter = modelRepo.get(this.db, input.adapterModelId);
    if (!adapter) throw new FtError('FT_E4001', `模型不存在: ${input.adapterModelId}`);
    const adapterDetail = this.models.get(input.adapterModelId);
    if (adapterDetail.kind !== 'lora_adapter') {
      throw new FtError('FT_E4001', `所选模型不是 LoRA adapter（${adapterDetail.kind}）`, '合并只对 adapter 有意义');
    }

    const base = this.resolveBase(input.baseModelId, adapterDetail.adapter?.baseModel ?? null);
    const env = this.resolveEnvironment(input.environmentId);
    const provider = this.providers.requireOrRestore(env.runtime_id);

    const id = newId('mrg');
    const outHost = safeJoin(this.paths.dataDir, 'merges', id, 'output');
    fs.mkdirSync(outHost, { recursive: true });

    const job: MergeJob = {
      id,
      state: 'QUEUED',
      adapterModelId: adapter.id,
      adapterName: adapter.name,
      baseModelId: base.id,
      baseName: base.name,
      environmentId: env.id,
      runtimeId: env.runtime_id,
      dtype: input.dtype ?? 'bfloat16',
      outputPath: outHost,
      logPath: safeJoin(this.paths.logsDir, `merge-${id}.log`),
      stage: 'queued',
      message: null,
      progress: 0,
      resultModelId: null,
      errorCode: null,
      errorMessage: null,
      warnings: [],
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
    };
    this.jobs.set(id, job);
    this.bus.emit('merge_state', { mergeId: id, state: job.state }, id);

    // 模型行存的是 runtime 视角路径（Windows 上就是 D://...），但同一路径在 WSL 里必须变成 /mnt/d/...
    // 这里统一经 Provider 映射，避免把宿主路径直接交给发行版内的 Python。
    const baseRuntime = provider.toRuntimePath(base.path);
    const adapterRuntime = provider.toRuntimePath(adapter.path);
    if (!baseRuntime) throw new FtError('FT_E1203', `基座路径无法映射到运行时: ${base.path}`);
    if (!adapterRuntime) throw new FtError('FT_E1203', `adapter 路径无法映射到运行时: ${adapter.path}`);

    try {
      await this.launch(job, provider, env.root_path, baseRuntime, adapterRuntime);
    } catch (e) {
      this.fail(job, 'FT_E5003', (e as Error).message);
      throw e;
    }
    return job;
  }

  async cancel(id: string): Promise<MergeJob> {
    const job = this.get(id);
    if (TERMINAL.includes(job.state)) return job;
    const run = this.running.get(id);
    if (run?.child?.pid) {
      killTree(run.child.pid);
    }
    this.finish(job, 'CANCELLED');
    return job;
  }

  /* ------------------------------- internals ------------------------------ */

  private async launch(
    job: MergeJob,
    provider: ReturnType<ProviderRegistry['requireOrRestore']>,
    envRoot: string,
    baseRuntime: string,
    adapterRuntime: string,
  ): Promise<void> {
    const python = provider.venvPython(envRoot);
    const scriptHost = path.join(this.workerDir, 'ftstudio_worker', 'merge_runner.py');
    if (!fs.existsSync(scriptHost)) {
      throw new FtError('FT_E5003', `找不到合并脚本: ${scriptHost}`);
    }
    const scriptRuntime = provider.toRuntimePath(scriptHost);
    if (!scriptRuntime) throw new FtError('FT_E1203', `合并脚本路径无法映射到运行时: ${scriptHost}`);

    const outRuntime = provider.toRuntimePath(job.outputPath);
    if (!outRuntime) throw new FtError('FT_E1203', `输出目录无法映射到运行时: ${job.outputPath}`);

    const configHost = safeJoin(this.paths.dataDir, 'merges', job.id, 'merge_config.json');
    fs.writeFileSync(
      configHost,
      JSON.stringify(
        {
          base_model: baseRuntime,
          adapter: adapterRuntime,
          output_dir: outRuntime,
          dtype: job.dtype,
          verify: true,
        },
        null,
        2,
      ),
      'utf8',
    );
    const configRuntime = provider.toRuntimePath(configHost);
    if (!configRuntime) throw new FtError('FT_E1203', `配置路径无法映射到运行时: ${configHost}`);

    const logStream = fs.createWriteStream(job.logPath, { flags: 'a' });
    const child = provider.spawn({
      command: python,
      args: [scriptRuntime, configRuntime],
      cwd: job.outputPath,
      env: { PYTHONUNBUFFERED: '1' },
    });

    this.running.set(job.id, { child, logStream });
    job.state = 'RUNNING';
    job.startedAt = new Date().toISOString();
    job.stage = 'starting';
    this.bus.emit('merge_state', { mergeId: job.id, state: job.state }, job.id);

    let buffered = '';
    let sawDone = false;
    let sawFailure: { code: string; message: string } | null = null;

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      logStream.write(text);
      buffered += text;
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('[FT-MERGE] ')) continue;
        try {
          const evt = JSON.parse(trimmed.slice('[FT-MERGE] '.length)) as {
            stage: string;
            code?: string;
            message?: string;
            verified?: boolean;
            detail?: string;
          };
          job.stage = evt.stage;
          job.message = evt.message ?? evt.detail ?? null;
          job.progress = mergeStageProgress(evt.stage);
          if (evt.stage === 'done') sawDone = true;
          if (evt.stage === 'failed') {
            sawFailure = { code: evt.code ?? 'FT_E5001', message: evt.message ?? '合并失败' };
          }
          this.bus.emit('merge_progress', { mergeId: job.id, ...evt }, job.id);
        } catch {
          // 非协议行，已写入日志
        }
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => logStream.write(chunk));

    child.on('error', (err) => {
      logStream.end();
      this.running.delete(job.id);
      this.fail(job, 'FT_E5003', `合并进程启动失败: ${err.message}`);
    });

    child.on('close', (code, signal) => {
      logStream.end();
      this.running.delete(job.id);
      if (TERMINAL.includes(job.state)) return;
      if (sawFailure) {
        this.fail(job, sawFailure.code, sawFailure.message);
        return;
      }
      if (!sawDone || code !== 0) {
        this.fail(job, 'FT_E5003', `合并进程异常退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`);
        return;
      }
      void this.complete(job, outRuntime);
    });
  }

  private async complete(job: MergeJob, outRuntime: string): Promise<void> {
    const hasWeights = fs.readdirSync(job.outputPath).some((f) => f.endsWith('.safetensors') || f.endsWith('.bin'));
    if (!hasWeights) {
      this.fail(job, 'FT_E2004', '合并进程报告成功，但输出目录没有权重文件');
      return;
    }
    try {
      // 复用导入逻辑：产物必须能被真实解析，才允许进入模型库
      const imported = await this.models.import({
        path: outRuntime,
        name: `${job.baseName}+${job.adapterName}`,
        runtimeId: job.runtimeId,
      });
      job.resultModelId = imported.id;
      job.warnings = imported.warnings;
    } catch (e) {
      this.fail(job, 'FT_E2004', `产物已生成但导入失败: ${(e as Error).message}`);
      return;
    }
    this.finish(job, 'COMPLETED');
    log.info('merge completed', { mergeId: job.id, modelId: job.resultModelId });
  }

  private fail(job: MergeJob, code: string, message: string): void {
    if (TERMINAL.includes(job.state)) return;
    job.errorCode = code;
    job.errorMessage = message;
    this.finish(job, 'FAILED');
    log.warn('merge failed', { mergeId: job.id, code, message });
  }

  private finish(job: MergeJob, state: MergeState): void {
    job.state = state;
    job.finishedAt = new Date().toISOString();
    this.bus.emit('merge_state', { mergeId: job.id, state, errorCode: job.errorCode }, job.id);
  }

  /** 未指定基座时，用 adapter 记录的 base_model 做匹配；匹配不到就要求显式选择。 */
  private resolveBase(baseModelId: string | undefined, recordedBase: string | null) {
    if (baseModelId) {
      const row = modelRepo.get(this.db, baseModelId);
      if (!row) throw new FtError('FT_E4001', `基座模型不存在: ${baseModelId}`);
      return row;
    }
    const candidates = modelRepo.list(this.db).filter((m) => m.kind !== 'lora_adapter');
    if (candidates.length === 1) return candidates[0]!;

    if (recordedBase) {
      const needle = recordedBase.toLowerCase();
      const tail = needle.split(/[/\\]/).filter(Boolean).pop() ?? needle;
      const matches = candidates.filter((m) => {
        const p = m.path.toLowerCase();
        return p.endsWith(needle) || p.includes(tail) || needle.includes(m.name.toLowerCase());
      });
      if (matches.length === 1) return matches[0]!;
    }
    const list = candidates.map((m) => `· ${m.name}（${m.path}）`).join('\n');
    throw new FtError(
      'FT_E2002',
      '无法自动确定基座模型，请显式指定',
      recordedBase ? `adapter 记录的基座：${recordedBase}\n可选：\n${list}` : `可选：\n${list}`,
    );
  }

  private resolveEnvironment(environmentId?: string) {
    if (environmentId) {
      const env = environmentRepo.get(this.db, environmentId);
      if (!env) throw new FtError('FT_E1103', `环境不存在: ${environmentId}`);
      if (env.status !== 'ready') throw new FtError('FT_E1103', `环境状态不是 ready: ${env.status}`);
      return env;
    }
    const ready = environmentRepo.list(this.db).filter((e) => e.status === 'ready');
    if (ready.length === 0) throw new FtError('FT_E1101', '没有可用环境，无法执行合并');
    return ready[0]!;
  }
}

export function mergeStageProgress(stage: string): number {
  const table: Record<string, number> = {
    starting: 5,
    checked: 12,
    base_loaded: 35,
    adapter_loaded: 45,
    merged: 60,
    saved: 80,
    verified: 95,
    done: 100,
  };
  return table[stage] ?? 0;
}
