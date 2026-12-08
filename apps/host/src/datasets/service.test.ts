import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../store/driver.js';
import { runMigrations } from '../store/migrate.js';
import { DatasetService, shuffleDeterministic } from './service.js';
import type { AppPaths } from '../util/paths.js';

let root: string;
let paths: AppPaths;
let db: Db;
let source: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-split-'));
  paths = {
    dataDir: root,
    dbPath: path.join(root, 'data/metadata.db'),
    logsDir: path.join(root, 'logs'),
    tasksDir: path.join(root, 'tasks'),
    envsDir: path.join(root, 'environments'),
    modelsDir: path.join(root, 'models'),
    datasetsDir: path.join(root, 'datasets'),
    exportsDir: path.join(root, 'exports'),
    workerDir: path.join(root, 'worker'),
    runtimeDir: path.join(root, 'runtime'),
    lockFile: path.join(root, 'core.lock'),
  };
  fs.mkdirSync(paths.datasetsDir, { recursive: true });
  db = new Db(':memory:');
  runMigrations(db);

  source = path.join(root, 'train.jsonl');
  const lines = Array.from({ length: 20 }, (_, i) =>
    JSON.stringify({ instruction: `问题 ${i}`, input: '', output: `回答 ${i}` }),
  );
  fs.writeFileSync(source, lines.join('\n') + '\n', 'utf8');
});

afterAll(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('数据集导入与划分', () => {
  it('导入后落库并生成报告', async () => {
    const svc = new DatasetService(db, paths);
    const { dataset, report } = await svc.import({ path: source });
    expect(dataset.sampleCount).toBe(20);
    expect(dataset.schemaKind).toBe('alpaca');
    expect(report.blockingCount).toBe(0);
    expect(svc.list()).toHaveLength(1);
  });

  it('划分生成真实文件且计数正确', async () => {
    const svc = new DatasetService(db, paths);
    const [dataset] = svc.list();
    const version = await svc.split(dataset!.id, { ratio: 0.2, seed: 7 });

    expect(version.sampleCount).toBe(20);
    expect(version.valCount).toBe(4);
    expect(version.trainCount).toBe(16);
    expect(fs.existsSync(version.trainPath!)).toBe(true);
    expect(fs.existsSync(version.valPath!)).toBe(true);

    const trainLines = fs.readFileSync(version.trainPath!, 'utf8').trim().split('\n');
    expect(trainLines).toHaveLength(16);
    // alpaca 源数据保持 alpaca 结构
    const first = JSON.parse(trainLines[0]!) as Record<string, unknown>;
    expect(first).toHaveProperty('instruction');
    expect(first).toHaveProperty('output');
    expect(version.checksum).toMatch(/^[a-f0-9]{64}$/);
  });

  it('同 seed 划分结果可复现（校验和一致）', async () => {
    const svc = new DatasetService(db, paths);
    const [dataset] = svc.list();
    const v2 = await svc.split(dataset!.id, { ratio: 0.2, seed: 7 });
    const v3 = await svc.split(dataset!.id, { ratio: 0.2, seed: 7 });
    expect(v2.checksum).toBe(v3.checksum);
    expect(v2.version + 1).toBe(v3.version);

    const v4 = await svc.split(dataset!.id, { ratio: 0.2, seed: 99 });
    expect(v4.checksum).not.toBe(v2.checksum);
  });

  it('校验可重复执行并更新画像', async () => {
    const svc = new DatasetService(db, paths);
    const [dataset] = svc.list();
    const report = await svc.validate(dataset!.id);
    expect(report.profile.totalSamples).toBe(20);
    expect(svc.profile(dataset!.id).schema).toBe('alpaca');
  });

  it('预览分页不返回全量数据', async () => {
    const svc = new DatasetService(db, paths);
    const [dataset] = svc.list();
    const page = await svc.preview(dataset!.id, 5, 3);
    expect(page.rows).toHaveLength(3);
    expect(page.rows[0]!.index).toBe(5);
    expect(page.rows[0]!.turns?.[0]?.role).toBe('user');
  });

  it('版本列表按版本号倒序', async () => {
    const svc = new DatasetService(db, paths);
    const [dataset] = svc.list();
    const versions = svc.versions(dataset!.id);
    expect(versions.length).toBeGreaterThanOrEqual(3);
    expect(versions[0]!.version).toBeGreaterThan(versions[1]!.version);
  });
});

describe('确定性洗牌', () => {
  it('同 seed 同结果，不同 seed 不同结果', () => {
    const input = Array.from({ length: 50 }, (_, i) => i);
    expect(shuffleDeterministic(input, 1)).toEqual(shuffleDeterministic(input, 1));
    expect(shuffleDeterministic(input, 1)).not.toEqual(shuffleDeterministic(input, 2));
    // 不丢元素
    expect(new Set(shuffleDeterministic(input, 3)).size).toBe(50);
  });
});
