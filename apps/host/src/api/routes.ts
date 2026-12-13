import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HostConfig } from '../config.js';
import type { Db } from '../store/driver.js';
import type { EventBus } from '../events/bus.js';
import type { ProbeService } from '../probes/index.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { EnvironmentManager } from '../env/manager.js';
import type { WorkerSupervisor } from '../ipc/supervisor.js';
import { FtError, capabilityOf, type ExperimentRecordDTO, type ProbeReport } from '@ft/protocol';
import {
  configRepo,
  datasetRepo,
  environmentRepo,
  experimentRepo,
  modelRepo,
  toDatasetDTO,
  toEnvironmentDTO,
  taskRepo,
  toTaskDTO,
} from '../store/repos.js';
import type { DatasetService, ModelService } from '../datasets/service.js';
import { describeProbe, probeArchitecture } from '../models/probe-arch.js';
import type { TaskManager } from '../tasks/manager.js';
import type { EvalManager, CreateEvalInput } from '../tasks/eval.js';
import type { MergeManager, CreateMergeInput } from '../tasks/merge.js';
import type { CompareManager, CreateCompareInput } from '../tasks/compare.js';
import type { RunnerManager, CreateRunnerInput } from '../tasks/runner.js';
import { currentSchemaVersion } from '../store/migrate.js';
import type { Router } from './router.js';
import { safeJoin } from '../util/paths.js';
import { readJsonBody } from './router.js';
import { createLogger } from '../logger.js';

const log = createLogger('api');

export interface CoreContext {
  config: HostConfig;
  db: Db;
  bus: EventBus;
  probes: ProbeService;
  providers: ProviderRegistry;
  envs: EnvironmentManager;
  supervisor: WorkerSupervisor;
  models: ModelService;
  datasets: DatasetService;
  tasks: TaskManager;
  evals: EvalManager;
  merges: MergeManager;
  compares: CompareManager;
  runners: RunnerManager;
  startedAt: number;
  /** 最近一次探测报告（Providers 已根据它刷新） */
  probe: ProbeReport | null;
}

export function registerRoutes(router: Router, ctx: CoreContext): void {
  router
    .add('GET', '/api/health', () => ({
      ok: true,
      version: '0.1.0',
      uptimeMs: Date.now() - ctx.startedAt,
      pid: process.pid,
      schemaVersion: currentSchemaVersion(ctx.db),
    }))
    .add('GET', '/api/bootstrap', () => ({
      token: ctx.config.wsToken,
      coreVersion: '0.1.0',
      dataDir: ctx.config.dataDir,
      port: ctx.config.port,
      workerDir: ctx.config.workerDir,
      schemaVersion: currentSchemaVersion(ctx.db),
    }))
    .add('GET', '/api/core/info', () => ({
      dataDir: ctx.config.dataDir,
      port: ctx.config.port,
      schemaVersion: currentSchemaVersion(ctx.db),
      uptimeMs: Date.now() - ctx.startedAt,
      probeAt: ctx.probe?.generatedAt ?? null,
    }))
    .add('GET', '/api/probes/report', async ({ query }) => {
      const scope = (query.get('scope') ?? 'all') as Parameters<ProbeService['run']>[0];
      const report = ctx.probe ?? (await ctx.probes.run(scope));
      return { report, runtimes: ctx.providers.dtoList(report) };
    })
    .add('POST', '/api/probes/refresh', async ({ body }) => {
      const scope = ((body as { scope?: string } | null)?.scope ?? 'all') as Parameters<ProbeService['run']>[0];
      ctx.bus.emit('probe_started', { scope });
      const report = await ctx.probes.run(scope);
      ctx.providers.refresh(report);
      await ctx.providers.probeRuntimes(report);
      ctx.probe = report;
      ctx.bus.emit('probe_result', { report, runtimes: ctx.providers.dtoList(report) });
      return { report, runtimes: ctx.providers.dtoList(report) };
    })
    .add('GET', '/api/runtimes/:id/probe', ({ params }) => {
      const id = params.id as string;
      const probe = ctx.providers.probeOf(id);
      if (!probe) throw new FtError('FT_E1201', `运行时尚未探测: ${id}`);
      return { runtimeProbe: probe };
    })
    .add('GET', '/api/runtimes', () => {
      if (!ctx.probe) return { runtimes: [] };
      return { runtimes: ctx.providers.dtoList(ctx.probe) };
    })
    .add('GET', '/api/environments', () => ({ environments: ctx.envs.list() }))
    .add('POST', '/api/environments', async ({ body }) => {
      const b = body as Partial<{ runtimeId: string; name: string; pythonVersion: string; manager: 'uv' | 'venv'; packages: string[] }>;
      if (!b.runtimeId || !b.name) throw new FtError('FT_E1103', '缺少 runtimeId 或 name');
      const created = await ctx.envs.create({
        runtimeId: b.runtimeId,
        name: b.name,
        ...(b.pythonVersion ? { pythonVersion: b.pythonVersion } : {}),
        ...(b.manager ? { manager: b.manager } : {}),
        ...(b.packages ? { packages: b.packages } : {}),
      });
      return { environment: created };
    })
    .add('POST', '/api/environments/attach', async ({ body }) => {
      const b = (body ?? {}) as { runtimeId?: string; distro?: string; path?: string; name?: string };
      if (!b.path) throw new FtError('FT_E1103', '缺少环境路径');
      let provider = b.runtimeId ? ctx.providers.get(b.runtimeId) : undefined;
      if (!provider && b.distro) provider = ctx.providers.ensureWsl(b.distro);
      if (!provider) provider = ctx.providers.preferred() ?? undefined;
      if (!provider) throw new FtError('FT_E1101', '没有可用的运行时');
      return {
        environment: await ctx.envs.attach({
          runtimeId: provider.id,
          path: b.path,
          ...(b.name ? { name: b.name } : {}),
        }),
      };
    })
    .add('DELETE', '/api/environments/:id', async ({ params, query }) => {
      const deleteFiles = query.get('files') !== '0';
      await ctx.envs.remove(params.id as string, deleteFiles);
      return { deleted: params.id };
    })
    .add('POST', '/api/environments/:id/verify', async ({ params }) => ctx.envs.verify(params.id as string))
    .add('POST', '/api/environments/:id/install', async ({ params, body }) => {
      const packages = (body as { packages?: string[] } | null)?.packages ?? [];
      if (!Array.isArray(packages) || packages.length === 0) throw new FtError('FT_E1104', '未指定要安装的依赖');
      return ctx.envs.installPackages(params.id as string, packages);
    })
    .add('GET', '/api/worker/status', () => ctx.supervisor.getStatus())
    .add('POST', '/api/worker/start', async ({ body }) => {
      const b = (body ?? {}) as { environmentId?: string; runtimeId?: string; pythonPath?: string };
      const pythonPath = await resolveWorkerPython(ctx, b);
      const provider = resolveProvider(ctx, b);
      const ready = await ctx.supervisor.start({
        provider,
        pythonPath,
        workerDir: ctx.config.workerDir,
        logPath: path.join(ctx.config.paths.logsDir, 'worker.log'),
      });
      return { ready: ready.payload, pythonPath, runtimeId: provider.id };
    })
    .add('POST', '/api/worker/stop', async () => {
      await ctx.supervisor.stop();
      return { stopped: true };
    })
    .add('POST', '/api/worker/ping', async () => {
      const env = await ctx.supervisor.request('ping', {}, { timeoutMs: 10_000, expect: ['worker_pong'] });
      return { pong: env.payload };
    })
    /* --------------------------------- 实验记录 -------------------------------- */
    .add('GET', '/api/experiments', () => ({ experiments: listExperiments(ctx) }))
    .add('GET', '/api/experiments/:id', ({ params }) => {
      const exp = listExperiments(ctx).find((e) => e.id === params.id);
      if (!exp) throw new FtError('FT_E9002', `实验不存在: ${params.id}`);
      return { experiment: exp };
    })
    /* ---------------------------------- 模型 ---------------------------------- */
    .add('GET', '/api/models', () => ({ models: ctx.models.list() }))
    .add('POST', '/api/models/import', async ({ body }) => {
      const b = (body ?? {}) as { path?: string; name?: string; runtimeId?: string; distro?: string };
      if (!b.path) throw new FtError('FT_E4001', '缺少目录路径');
      return {
        model: await ctx.models.import({
          path: b.path,
          ...(b.name ? { name: b.name } : {}),
          ...(b.runtimeId ? { runtimeId: b.runtimeId } : {}),
          ...(b.distro ? { distro: b.distro } : {}),
        }),
      };
    })
    .add('POST', '/api/models/:id/reimport', async ({ params }) => ({ model: await ctx.models.reimport(params.id as string) }))
    /* 用 transformers 的真实映射表回答「这个架构能不能训」，而不是靠架构名猜 */
    .add('POST', '/api/models/:id/probe-trainable', async ({ params, body }) => {
      const modelId = params.id as string;
      const model = modelRepo.get(ctx.db, modelId);
      if (!model) throw new FtError('FT_E4001', `模型不存在: ${modelId}`);
      const b = (body ?? {}) as { environmentId?: string };
      const env = b.environmentId
        ? environmentRepo.get(ctx.db, b.environmentId)
        : environmentRepo.list(ctx.db).find((e) => e.status === 'ready');
      if (!env) throw new FtError('FT_E1101', '没有可用环境，无法探测（需要装了 transformers 的 Python 环境）');
      if (env.status !== 'ready') throw new FtError('FT_E1103', `环境状态不是 ready: ${env.status}`);
      const provider = ctx.providers.requireOrRestore(env.runtime_id);
      const modelRuntime = provider.toRuntimePath(model.path);
      if (!modelRuntime) throw new FtError('FT_E1203', `模型路径无法映射到运行时: ${model.path}`);
      const probe = await probeArchitecture(
        provider,
        provider.venvPython(env.root_path),
        ctx.config.workerDir,
        modelRuntime,
      );
      return { probe, summary: describeProbe(probe), environmentId: env.id };
    })
    .add('DELETE', '/api/models/:id', ({ params }) => {
      ctx.models.remove(params.id as string);
      return { removed: params.id };
    })
    /* --------------------------------- 数据集 --------------------------------- */
    .add('GET', '/api/datasets', () => ({ datasets: ctx.datasets.list() }))
    .add('POST', '/api/datasets/import', async ({ body }) => {
      const b = (body ?? {}) as { path?: string; name?: string; schema?: 'alpaca' | 'sharegpt' | 'messages' | 'custom' };
      if (!b.path) throw new FtError('FT_E3001', '缺少数据集文件路径');
      return ctx.datasets.import({ path: b.path, ...(b.name ? { name: b.name } : {}), ...(b.schema ? { forceSchema: b.schema } : {}) });
    })
    .add('POST', '/api/datasets/:id/validate', async ({ params, body }) => {
      const maxChars = (body as { maxChars?: number } | null)?.maxChars;
      return ctx.datasets.validate(params.id as string, maxChars);
    })
    .add('GET', '/api/datasets/:id/report', ({ params }) => {
      const id = params.id as string;
      return { profile: ctx.datasets.profile(id), issues: ctx.datasets.issues(id) };
    })
    .add('GET', '/api/datasets/:id/preview', async ({ params, query }) => {
      const offset = Number(query.get('offset') ?? 0);
      const limit = Number(query.get('limit') ?? 50);
      return ctx.datasets.preview(params.id as string, Number.isFinite(offset) ? offset : 0, Number.isFinite(limit) ? limit : 50);
    })
    .add('POST', '/api/datasets/:id/split', async ({ params, body }) => {
      const b = (body ?? {}) as { ratio?: number; seed?: number; targetFormat?: 'auto' | 'alpaca' | 'sharegpt' };
      return { version: await ctx.datasets.split(params.id as string, {
        ratio: typeof b.ratio === 'number' ? b.ratio : 0.05,
        ...(typeof b.seed === 'number' ? { seed: b.seed } : {}),
        ...(b.targetFormat ? { targetFormat: b.targetFormat } : {}),
      }) };
    })
    .add('GET', '/api/datasets/:id/versions', ({ params }) => ({ versions: ctx.datasets.versions(params.id as string) }))
    .add('POST', '/api/datasets/:id/token-stats', async ({ params, body }) => {
      const b = (body ?? {}) as { modelId?: string; modelPath?: string; limit?: number };
      return ctx.datasets.tokenStats(params.id as string, {
        ...(b.modelId ? { modelId: b.modelId } : {}),
        ...(b.modelPath ? { modelPath: b.modelPath } : {}),
        ...(typeof b.limit === 'number' ? { limit: b.limit } : {}),
      });
    })
    .add('POST', '/api/tasks', async ({ body }) => {
      const b = (body ?? {}) as {
        environmentId?: string;
        modelId?: string;
        datasetId?: string;
        method?: 'lora' | 'qlora';
        base?: Record<string, number | string | boolean>;
        lora?: { rank: number; alpha: number; dropout: number; targetModules: string[] };
        quant?: { quantType?: string; doubleQuant?: boolean; computeDtype?: string };
        preset?: string;
        engine?: string;
      };
      if (!b.environmentId || !b.modelId || !b.datasetId) {
        throw new FtError('FT_E2002', '缺少 environmentId / modelId / datasetId');
      }
      return {
        task: await ctx.tasks.create({
          environmentId: b.environmentId,
          modelId: b.modelId,
          datasetId: b.datasetId,
          method: b.method ?? 'lora',
          base: b.base ?? {},
          lora: b.lora ?? { rank: 8, alpha: 16, dropout: 0.05, targetModules: [] },
          ...(b.quant ? { quant: b.quant } : {}),
          ...(b.preset ? { preset: b.preset } : {}),
          ...(b.engine ? { engine: b.engine } : {}),
        }),
      };
    })
    .add('POST', '/api/tasks/:id/start', async ({ params }) => ({ task: await ctx.tasks.start(params.id as string) }))
    .add('POST', '/api/tasks/:id/stop', async ({ params, body }) => {
      const mode = ((body as { mode?: 'checkpoint' | 'abort' } | null)?.mode ?? 'checkpoint') as 'checkpoint' | 'abort';
      return { task: await ctx.tasks.stop(params.id as string, mode) };
    })
    .add('POST', '/api/tasks/:id/resume', async ({ params }) => ({ task: await ctx.tasks.resume(params.id as string) }))
    .add('POST', '/api/tasks/:id/export', ({ params }) => {
      const id = params.id as string;
      const task = ctx.tasks.detail(id).task;
      const source = safeJoin(ctx.config.paths.tasksDir, id, 'output', 'adapter');
      if (!fs.existsSync(source)) {
        throw new FtError('FT_E2003', '没有可导出的 Adapter', '训练完成后会在 output/adapter 生成权重');
      }
      const dest = safeJoin(ctx.config.paths.exportsDir, id, 'adapter');
      fs.mkdirSync(dest, { recursive: true });
      fs.cpSync(source, dest, { recursive: true, force: true });

      const files = fs
        .readdirSync(dest, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => {
          const full = path.join(dest, e.name);
          const bytes = fs.readFileSync(full);
          return {
            name: e.name,
            sizeBytes: bytes.length,
            sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
          };
        });

      const manifest = {
        taskId: id,
        state: task.state,
        exportedAt: new Date().toISOString(),
        source,
        destination: dest,
        files,
        note: '仅导出 LoRA Adapter；与基础模型合并为完整模型尚未实现（Phase 4 后续）',
      };
      const manifestPath = safeJoin(ctx.config.paths.exportsDir, id, 'manifest.json');
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
      return { exportPath: dest, manifestPath, files };
    })
    .add('GET', '/api/tasks/:id', ({ params }) => ctx.tasks.detail(params.id as string))
    .add('GET', '/api/tasks', ({ query }) => {
      const limit = Number(query.get('limit') ?? 100);
      return { tasks: taskRepo.list(ctx.db, Number.isFinite(limit) ? limit : 100).map(toTaskDTO) };
    })
    /* --------------------------------- 批量评估 -------------------------------- */
    /* --------------------------------- Adapter 合并 -------------------------------- */
    /* -------------------------------- Prompt 对比 -------------------------------- */
    .add('GET', '/api/comparisons', () => ({ comparisons: ctx.compares.list() }))
    .add('POST', '/api/comparisons', async ({ body }) => {
      const b = (body ?? {}) as CreateCompareInput;
      if (!b.baseModelId) throw new FtError('FT_E2002', '缺少 baseModelId');
      return { comparison: await ctx.compares.create(b) };
    })
    .add('GET', '/api/comparisons/:id', ({ params }) => ({ comparison: ctx.compares.get(params.id as string) }))
    .add('POST', '/api/comparisons/:id/cancel', async ({ params }) => {
      return { comparison: await ctx.compares.cancel(params.id as string) };
    })
    .add('GET', '/api/merges', () => ({ merges: ctx.merges.list() }))
    .add('POST', '/api/merges', async ({ body }) => {
      const b = (body ?? {}) as CreateMergeInput;
      if (!b.adapterModelId) throw new FtError('FT_E2002', '缺少 adapterModelId');
      return { merge: await ctx.merges.create(b) };
    })
    .add('GET', '/api/merges/:id', ({ params }) => ({ merge: ctx.merges.get(params.id as string) }))
    .add('POST', '/api/merges/:id/cancel', async ({ params }) => ({ merge: await ctx.merges.cancel(params.id as string) }))
    .add('GET', '/api/evaluations', () => ({ evaluations: ctx.evals.list() }))
    .add('POST', '/api/evaluations', async ({ body }) => {
      const b = (body ?? {}) as CreateEvalInput;
      return { evaluation: await ctx.evals.run(b) };
    })
    .add('GET', '/api/evaluations/:id', ({ params }) => ctx.evals.detail(params.id as string))
    .add('POST', '/api/evaluations/:id/stop', async ({ params }) => ({ evaluation: await ctx.evals.stop(params.id as string) }))
    /* -------------------------------- 运行模型 -------------------------------- */
    .add('GET', '/api/runners', () => ({ runners: ctx.runners.list() }))
    .add('POST', '/api/runners', async ({ body }) => {
      const b = (body ?? {}) as CreateRunnerInput;
      if (!b.modelId) throw new FtError('FT_E2002', '缺少 modelId');
      return { runner: await ctx.runners.create(b) };
    })
    .add('GET', '/api/runners/:id', ({ params }) => ({ runner: ctx.runners.get(params.id as string) }))
    .add('POST', '/api/runners/:id/messages', async ({ params, body }) => {
      const content = (body as { content?: string } | null)?.content;
      if (typeof content !== 'string') throw new FtError('FT_E2002', '缺少 content');
      return { runner: await ctx.runners.send(params.id as string, content) };
    })
    .add('POST', '/api/runners/:id/stop', async ({ params }) => ({ runner: await ctx.runners.stop(params.id as string) }))
    .add('POST', '/api/runners/:id/reset', ({ params }) => ({ runner: ctx.runners.reset(params.id as string) }))
    .add('PATCH', '/api/runners/:id', ({ params, body }) => {
      const b = (body ?? {}) as { system?: string; params?: Record<string, number | string> };
      return {
        runner: ctx.runners.update(params.id as string, {
          ...(typeof b.system === 'string' ? { system: b.system } : {}),
          ...(b.params ? { params: b.params } : {}),
        }),
      };
    })
    .add('DELETE', '/api/runners/:id', ({ params }) => ({ runner: ctx.runners.close(params.id as string) }))
    .add('GET', '/api/capabilities/:runtimeId', ({ params }) => {
      const id = params.runtimeId as string;
      const runtime = ctx.probe ? ctx.providers.dtoList(ctx.probe).find((r) => r.id === id) : null;
      if (!runtime) throw new FtError('FT_E1103', `未知运行时: ${id}`);
      return {
        runtime,
        bitsandbytes: capabilityOf(runtime.capabilityMatrix, 'bitsandbytes_4bit'),
        matrix: runtime.capabilityMatrix,
      };
    });
}


function listExperiments(ctx: CoreContext): ExperimentRecordDTO[] {
  return experimentRepo.list(ctx.db).map((row) => {
    const config = row.config_id ? configRepo.get(ctx.db, row.config_id) : undefined;
    const model = row.model_id ? modelRepo.get(ctx.db, row.model_id) : undefined;
    const env = environmentRepo.get(ctx.db, JSON.parse(row.environment_snapshot_json ?? '{}').environmentId ?? '');
    const version = row.dataset_version_id
      ? ctx.db.get<{ dataset_id: string }>('SELECT dataset_id FROM dataset_versions WHERE id = ?', [row.dataset_version_id])
      : undefined;
    const dataset = version ? datasetRepo.get(ctx.db, version.dataset_id) : undefined;

    let parsed: Record<string, unknown> = {};
    if (config) {
      try {
        parsed = {
          base: JSON.parse(config.base_json),
          lora: config.lora_json ? JSON.parse(config.lora_json) : null,
          quant: config.quant_json ? JSON.parse(config.quant_json) : null,
        };
      } catch {
        parsed = {};
      }
    }

    return {
      id: row.id,
      taskId: row.task_id,
      createdAt: row.created_at,
      modelName: model?.name ?? null,
      datasetName: dataset?.name ?? null,
      environmentName: env?.name ?? null,
      runtimeId: env?.runtime_id ?? null,
      method: config?.method ?? 'unknown',
      preset: config?.preset ?? 'custom',
      engine: config?.engine ?? 'unknown',
      config: parsed,
      finalLoss: row.final_loss,
      bestEvalLoss: row.best_eval_loss,
      notes: row.notes,
    };
  });
}

function resolveProvider(ctx: CoreContext, b: { runtimeId?: string; environmentId?: string }) {
  if (b.environmentId) {
    const row = environmentRepo.get(ctx.db, b.environmentId);
    if (!row) throw new FtError('FT_E1103', `环境不存在: ${b.environmentId}`);
    return ctx.providers.require(row.runtime_id);
  }
  const id = b.runtimeId ?? ctx.providers.listAvailable()[0]?.id;
  if (!id) throw new FtError('FT_E1101', '没有可用的运行时');
  return ctx.providers.require(id);
}

/**
 * Worker 解释器优先级：显式 pythonPath > 指定环境 > 探测到的非虚拟环境解释器。
 * 不允许猜测不存在的路径。
 */
async function resolveWorkerPython(
  ctx: CoreContext,
  b: { environmentId?: string; pythonPath?: string; runtimeId?: string },
): Promise<string> {
  if (b.pythonPath) {
    if (!fs.existsSync(b.pythonPath)) throw new FtError('FT_E1101', `指定的 Python 不存在: ${b.pythonPath}`);
    return b.pythonPath;
  }
  if (b.environmentId) {
    const row = environmentRepo.get(ctx.db, b.environmentId);
    if (!row) throw new FtError('FT_E1103', `环境不存在: ${b.environmentId}`);
    const provider = ctx.providers.require(row.runtime_id);
    const py = provider.venvPython(row.root_path);
    const hostPy = provider.toHostPath(py);
    if (hostPy && !fs.existsSync(hostPy)) throw new FtError('FT_E1101', `环境解释器不存在: ${hostPy}`);
    return py;
  }
  if (ctx.config.pythonOverride) return ctx.config.pythonOverride;

  const runtimeId = b.runtimeId ?? ctx.providers.preferred()?.id;
  if (runtimeId) {
    const rp = ctx.providers.probeOf(runtimeId);
    const candidate = rp?.pythons[0];
    if (candidate) return candidate.path;
  }

  const list = ctx.probe?.pythons.value ?? [];
  const fallback = list.find((p) => !p.isVenv) ?? list[0];
  if (!fallback) throw new FtError('FT_E1101', '未发现可用的 Python 解释器，无法启动 Worker');
  return fallback.path;
}

export async function parseBody(req: import('node:http').IncomingMessage): Promise<unknown> {
  try {
    return await readJsonBody(req);
  } catch (e) {
    log.warn('body parse failed', { error: (e as Error).message });
    throw new FtError('FT_E9002', `请求体解析失败: ${(e as Error).message}`);
  }
}
