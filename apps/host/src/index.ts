import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { ensureDirs } from './util/paths.js';
import { isPidAlive, killTree } from './util/exec.js';
import { Db } from './store/driver.js';
import { runMigrations, currentSchemaVersion } from './store/migrate.js';
import { environmentRepo, evalRepo, processRepo, taskRepo } from './store/repos.js';
import { EventBus } from './events/bus.js';
import { ProbeService } from './probes/index.js';
import { ProviderRegistry } from './providers/registry.js';
import { EnvironmentManager } from './env/manager.js';
import { WorkerSupervisor } from './ipc/supervisor.js';
import { DatasetService, ModelService } from './datasets/service.js';
import { TaskManager } from './tasks/manager.js';
import { MergeManager } from './tasks/merge.js';
import { CompareManager } from './tasks/compare.js';
import { EvalManager } from './tasks/eval.js';
import { RunnerManager } from './tasks/runner.js';
import { createServer } from './api/server.js';
import type { CoreContext } from './api/routes.js';

const log = createLogger('core');

function acquireSingleInstanceLock(lockFile: string): () => void {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  if (fs.existsSync(lockFile)) {
    const raw = fs.readFileSync(lockFile, 'utf8');
    const pid = Number.parseInt(raw.split('\n')[0] ?? '', 10);
    if (Number.isFinite(pid) && pid !== process.pid && isPidAlive(pid)) {
      throw new Error(`已有 Core 实例在运行（pid=${pid}）。如需强制启动，请删除 ${lockFile}`);
    }
  }
  fs.writeFileSync(lockFile, `${process.pid}\n${new Date().toISOString()}\n`, 'utf8');
  return () => {
    try {
      const raw = fs.readFileSync(lockFile, 'utf8');
      if (Number.parseInt(raw.split('\n')[0] ?? '', 10) === process.pid) fs.unlinkSync(lockFile);
    } catch {
      /* 已被清理 */
    }
  };
}

/** 上次异常退出留下的 Worker 进程与任务状态处理（NFR-01）。 */
function recoverAfterCrash(ctx: { db: Db; bus: EventBus; supervisor: WorkerSupervisor }): void {
  const registered = processRepo.list(ctx.db);
  for (const entry of registered) {
    if (isPidAlive(entry.pid)) {
      log.warn('killing orphan worker', { pid: entry.pid, taskId: entry.task_id });
      killTree(entry.pid);
    }
    processRepo.unregister(ctx.db, entry.pid);
  }

  // 环境若停在 creating/installing，说明上次安装被打断：标记 broken，由用户重新校验
  const stuckEnvs = environmentRepo.list(ctx.db).filter((e) => e.status === 'creating' || e.status === 'installing');
  for (const env of stuckEnvs) {
    log.warn('environment left in transient state', { id: env.id, name: env.name, status: env.status });
    environmentRepo.update(ctx.db, env.id, { status: 'broken' });
    ctx.bus.emit('env_progress', {
      environmentId: env.id,
      phase: 'reconciled',
      detail: '上次操作被中断，状态已标记为异常，请重新检查',
    });
  }

  const stuck = taskRepo.byState(ctx.db, ['RUNNING', 'CHECKPOINTING']);
  for (const task of stuck) {
    log.warn('task interrupted by core restart', { taskId: task.id, state: task.state });
    ctx.db.run(
      `UPDATE training_tasks SET state='INTERRUPTED', updated_at=?, error_code='FT-E5003', error_message=? WHERE id=?`,
      [new Date().toISOString(), 'Core 重启前任务未正常结束', task.id],
    );
    ctx.bus.emit('task_state_changed', { taskId: task.id, from: task.state, to: 'INTERRUPTED', reason: 'core restart' }, task.id);
  }

  const stuckEvals = evalRepo.byState(ctx.db, ['CREATED', 'RUNNING']);
  for (const row of stuckEvals) {
    log.warn('evaluation interrupted by core restart', { evalId: row.id, state: row.state });
    evalRepo.setState(ctx.db, row.id, 'INTERRUPTED', { errorCode: 'FT-E5003', errorMessage: 'Core 重启前评估未正常结束' });
    ctx.bus.emit('eval_state_changed', { evaluationId: row.id, from: row.state, to: 'INTERRUPTED', reason: 'core restart' }, row.id);
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  ensureDirs(config.paths);
  log.info('starting core', { dataDir: config.dataDir, port: config.port, node: process.version });

  const releaseLock = acquireSingleInstanceLock(config.lockFile);
  // 显式启动标记：与日志里的 exit 记录配对，用来区分"自己退出"和"被外部终止"
  log.info('core starting', {
    pid: process.pid,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    dataDir: config.paths.dataDir,
    port: config.port,
  });
  const db = new Db(config.paths.dbPath);
  const applied = runMigrations(db);
  log.info('database ready', { schemaVersion: currentSchemaVersion(db), appliedMigrations: applied });

  const bus = new EventBus();
  const probes = new ProbeService();
  const providers = new ProviderRegistry();
  const supervisor = new WorkerSupervisor(bus);
  const envs = new EnvironmentManager(db, providers, probes, config.paths, (event, payload) => {
    bus.emit(event, payload);
  });

  const models = new ModelService(db, config.paths, (event, payload) => bus.emit(event, payload), providers);
  const datasets = new DatasetService(db, config.paths, (event, payload) => bus.emit(event, payload));

  const tasks = new TaskManager(db, providers, supervisor, bus, config.paths, config.workerDir);
  const merges = new MergeManager(db, providers, bus, config.paths, config.workerDir, models);
  const compares = new CompareManager(db, providers, bus, config.paths, config.workerDir, models);
  const evals = new EvalManager(db, providers, supervisor, bus, config.paths, config.workerDir);
  const runners = new RunnerManager(db, providers, bus, config.paths, config.workerDir, models);

  const ctx: CoreContext = {
    config,
    db,
    bus,
    probes,
    providers,
    envs,
    supervisor,
    models,
    datasets,
    tasks,
    merges,
    compares,
    evals,
    runners,
    startedAt: Date.now(),
    probe: null,
  };

  recoverAfterCrash({ db, bus, supervisor });

  // 首次探测：不阻塞监听，探测完成后推送
  const initProbe = async () => {
    try {
      bus.emit('probe_started', { scope: 'all' });
      const report = await probes.run('all', (step) => bus.emit('probe_progress', { step }));
      providers.refresh(report);

      // 已登记但自动枚举不到的运行时（例如 wsl.exe 被策略阻止时手工指定过的发行版）需要恢复，
      // 否则引用它的环境会指向一个不存在的 Provider。
      const knownRuntimes = new Set(providers.list().map((p) => p.id));
      for (const env of environmentRepo.list(db)) {
        if (knownRuntimes.has(env.runtime_id)) continue;
        if (!env.runtime_id.startsWith('rt_wsl:')) continue;
        const distro = env.runtime_id.slice('rt_wsl:'.length);
        if (!distro || distro === 'none') continue;
        providers.ensureWsl(distro, '由已登记环境恢复');
        knownRuntimes.add(env.runtime_id);
        log.info('runtime restored from environment record', { runtimeId: env.runtime_id, env: env.name });
      }
      // 在各自 runtime 内部探测工具链（WSL 必须进发行版探测）
      bus.emit('probe_progress', { step: 'runtimes' });
      await providers.probeRuntimes(report);
      ctx.probe = report;
      // 持久化运行时能力快照，便于实验可复现
      for (const runtime of providers.list()) {
        const row = runtime.toDTO(runtime.capabilities(report, providers.probeOf(runtime.id)));
        db.run(
          `INSERT INTO runtimes (id, kind, distro, label, capabilities_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET label=excluded.label, capabilities_json=excluded.capabilities_json, updated_at=excluded.updated_at`,
          [row.id, row.kind, row.distro, row.label, JSON.stringify(row.capabilityMatrix), new Date().toISOString(), new Date().toISOString()],
        );
      }
      bus.emit('probe_result', { report, runtimes: providers.dtoList(report) });
      log.info('initial probe complete', { warnings: report.warnings.length });
    } catch (e) {
      const message = (e as Error).message;
      log.error('initial probe failed', { message });
      bus.emit('probe_failed', { message });
    }
  };
  void initProbe();

  const handle = createServer(ctx);
  await new Promise<void>((resolve, reject) => {
    handle.server.once('error', reject);
    handle.server.listen(config.port, config.host, () => resolve());
  });

  bus.emit('core_ready', {
    version: '0.1.0',
    port: config.port,
    uiDir: handle.uiDir,
    startedAt: new Date(ctx.startedAt).toISOString(),
  });

  log.info('core listening', {
    url: `http://${config.host}:${config.port}`,
    ui: handle.uiDir ?? '(未构建前端)',
    workerDir: config.workerDir,
  });
  // 便于桌面壳/脚本解析启动结果
  process.stdout.write(`FT_CORE_READY ${JSON.stringify({ port: config.port, url: `http://${config.host}:${config.port}`, token: config.wsToken })}\n`);

  let shuttingDown = false;
  // exitCode 必须区分"正常停止"与"崩溃"：统一 exit(0) 会让守护者把崩溃当成优雅退出，从此不再拉起进程
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('shutting down', { signal, exitCode });
    try {
      runners.shutdown();
    } catch (e) {
      log.warn('runner shutdown failed', { error: (e as Error).message });
    }
    try {
      await supervisor.stop(5_000);
    } catch (e) {
      log.warn('worker stop failed', { error: (e as Error).message });
    }
    try {
      await handle.close();
    } catch {
      /* ignore */
    }
    db.close();
    releaseLock();
    process.exit(exitCode);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => {
    log.error('uncaught exception', { error: err.stack ?? err.message });
    void shutdown('uncaughtException', 70);
  });
  process.on('unhandledRejection', (reason) => {
    // 不退出：单次未处理的 Promise 不应带走整个 Core，但必须留下可检索的记录
    log.error('unhandled rejection', { reason: String(reason) });
  });
}

main().catch((e) => {
  log.error('core failed to start', { error: (e as Error).stack ?? String(e) });
  process.exit(1);
});
