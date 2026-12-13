import { describe, expect, it } from 'vitest';
import { Db } from './driver.js';
import { currentSchemaVersion, loadMigrations, runMigrations } from './migrate.js';
import { environmentRepo, evalRepo, taskWriteRepo, toEnvironmentDTO } from './repos.js';
import { canTransition, IllegalTransitionError } from '@ft/protocol';

function freshDb(): Db {
  return new Db(':memory:');
}

describe('数据库迁移', () => {
  it('首次执行应用全部迁移', () => {
    const db = freshDb();
    const count = runMigrations(db);
    expect(count).toBeGreaterThan(0);
    expect(currentSchemaVersion(db)).toBeGreaterThan(0);
    db.close();
  });

  it('重复执行幂等（不重复应用）', () => {
    const db = freshDb();
    const first = runMigrations(db);
    const second = runMigrations(db);
    expect(first).toBeGreaterThan(0);
    expect(second).toBe(0);
    db.close();
  });

  it('迁移文件名全部可解析且版本唯一', () => {
    const migrations = loadMigrations();
    const versions = migrations.map((m) => m.version);
    expect(new Set(versions).size).toBe(versions.length);
  });

  it('核心表均已创建', () => {
    const db = freshDb();
    runMigrations(db);
    const tables = db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")
      .map((r) => r.name);
    for (const t of ['projects', 'runtimes', 'environments', 'models', 'datasets', 'dataset_versions', 'training_tasks', 'training_configs', 'training_metrics', 'checkpoints', 'experiment_records', 'evaluations']) {
      expect(tables).toContain(t);
    }
    db.close();
  });
});

describe('环境仓储', () => {
  it('同一运行时下环境名唯一', () => {
    const db = freshDb();
    runMigrations(db);
    db.run(
      `INSERT INTO runtimes (id, kind, distro, label, capabilities_json, created_at, updated_at) VALUES ('rt_win','windows-native',NULL,'Windows','{}',?,?)`,
      [new Date().toISOString(), new Date().toISOString()],
    );
    environmentRepo.create(db, {
      runtimeId: 'rt_win',
      name: 'train',
      rootPath: 'C:/envs/train',
      hostPath: 'C:/envs/train',
      pythonVersion: '3.12.10',
      manager: 'venv',
      status: 'ready',
    });
    expect(() =>
      environmentRepo.create(db, {
        runtimeId: 'rt_win',
        name: 'train',
        rootPath: 'C:/envs/train2',
        hostPath: 'C:/envs/train2',
        pythonVersion: '3.12.10',
        manager: 'venv',
        status: 'ready',
      }),
    ).toThrow();
    db.close();
  });

  it('DTO 映射正确', () => {
    const db = freshDb();
    runMigrations(db);
    db.run(
      `INSERT INTO runtimes (id, kind, distro, label, capabilities_json, created_at, updated_at) VALUES ('rt_win','windows-native',NULL,'Windows','{}',?,?)`,
      [new Date().toISOString(), new Date().toISOString()],
    );
    const row = environmentRepo.create(db, {
      runtimeId: 'rt_win',
      name: 'e1',
      rootPath: 'C:/envs/e1',
      hostPath: null,
      pythonVersion: null,
      manager: 'uv',
      status: 'creating',
      deps: { torch: null },
    });
    const dto = toEnvironmentDTO(row);
    expect(dto.manager).toBe('uv');
    expect(dto.deps).toEqual({ torch: null });
    db.close();
  });
});

describe('任务状态机', () => {
  it('允许的跃迁', () => {
    expect(canTransition('CREATED', 'VALIDATING')).toBe(true);
    expect(canTransition('QUEUED', 'RUNNING')).toBe(true);
    expect(canTransition('RUNNING', 'CHECKPOINTING')).toBe(true);
    expect(canTransition('FAILED', 'QUEUED')).toBe(true);
  });

  it('拒绝非法跃迁与自环', () => {
    expect(canTransition('COMPLETED', 'RUNNING')).toBe(false);
    expect(canTransition('RUNNING', 'RUNNING')).toBe(false);
    expect(new IllegalTransitionError('RUNNING', 'CREATED').message).toContain('非法');
  });
});

describe('训练指标 upsert', () => {
  it('同一 step 的 train 与 eval 事件互不覆盖', () => {
    const db = freshDb();
    runMigrations(db);
    db.run(
      `INSERT INTO training_tasks (id, state, created_at, updated_at) VALUES ('t1','COMPLETED',?,?)`,
      [new Date().toISOString(), new Date().toISOString()],
    );

    taskWriteRepo.insertMetric(db, 't1', { step: 4, loss: 6.25, lr: 0.0005 });
    taskWriteRepo.insertMetric(db, 't1', { step: 4, evalLoss: 6.20 });

    const row = db.get<{ loss: number; eval_loss: number }>(
      'SELECT loss, eval_loss FROM training_metrics WHERE task_id = ? AND step = 4',
      ['t1'],
    );
    expect(row?.loss).toBeCloseTo(6.25, 6);
    expect(row?.eval_loss).toBeCloseTo(6.2, 6);
    db.close();
  });
});

describe('评估仓储', () => {
  it('创建 → 运行 → 结果落库 → 完成', () => {
    const db = freshDb();
    runMigrations(db);
    const id = evalRepo.create(db, {
      taskId: null,
      modelId: 'mdl_x',
      environmentId: 'env_x',
      runtimeId: 'rt_wsl:Ubuntu',
      datasetVersionId: 'dsv_x',
      adapterPath: '/mnt/d/data/tasks/tsk_x/output/adapter',
      evalPath: '/mnt/d/data/datasets/ds_x/v1/val.jsonl',
      options: { maxLen: 128, genCount: 2, compareBase: true },
      logPath: 'D:/data/tasks/evl_x/eval.log',
    });
    expect(evalRepo.get(db, id)?.state).toBe('CREATED');

    evalRepo.setState(db, id, 'RUNNING');
    const running = evalRepo.get(db, id);
    expect(running?.state).toBe('RUNNING');
    expect(running?.started_at).toBeTruthy();

    evalRepo.setResults(db, id, JSON.stringify({ variants: [{ variant: 'base', fullLoss: 6.2 }], generations: [] }));
    evalRepo.setState(db, id, 'COMPLETED');
    const done = evalRepo.get(db, id);
    expect(done?.state).toBe('COMPLETED');
    expect(done?.finished_at).toBeTruthy();
    expect(JSON.parse(done?.results_json ?? '{}').variants[0].fullLoss).toBe(6.2);
    db.close();
  });

  it('失败记录错误码；byState 只返回运行中的评估', () => {
    const db = freshDb();
    runMigrations(db);
    const input = {
      taskId: null,
      modelId: null,
      environmentId: 'env_x',
      runtimeId: 'rt_win',
      datasetVersionId: null,
      adapterPath: null,
      evalPath: 'D:/data/val.jsonl',
      options: {},
      logPath: '',
    };
    const a = evalRepo.create(db, input);
    const b = evalRepo.create(db, input);
    evalRepo.setState(db, a, 'RUNNING');
    evalRepo.setState(db, b, 'FAILED', { errorCode: 'FT-E2002', errorMessage: '评估进程退出码 1' });

    expect(evalRepo.byState(db, ['RUNNING']).map((r) => r.id)).toEqual([a]);
    expect(evalRepo.get(db, b)?.error_message).toContain('退出码');
    // 重新运行时清掉上一轮错误
    evalRepo.setState(db, b, 'RUNNING');
    expect(evalRepo.get(db, b)?.error_code).toBeNull();
    db.close();
  });
});
