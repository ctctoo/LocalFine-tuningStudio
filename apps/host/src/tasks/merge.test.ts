import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { Db } from '../store/driver.js';
import { runMigrations } from '../store/migrate.js';
import { environmentRepo, modelRepo } from '../store/repos.js';
import { buildPaths, type AppPaths } from '../util/paths.js';
import { EventBus } from '../events/bus.js';
import { MergeManager, mergeStageProgress } from './merge.js';
import { ModelService } from '../datasets/service.js';
import type { ProviderRegistry } from '../providers/registry.js';

let db: Db;
let paths: AppPaths;
let manager: MergeManager;

beforeEach(() => {
  db = new Db(':memory:');
  runMigrations(db);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-merge-'));
  paths = buildPaths(dataDir);
  fs.mkdirSync(paths.logsDir, { recursive: true });
  const models = new ModelService(db, paths);
  const providers = {
    requireOrRestore: () => {
      throw new Error('不应走到 provider 解析');
    },
  } as unknown as ProviderRegistry;
  manager = new MergeManager(db, providers, new EventBus(), paths, path.join(dataDir, 'worker'), models);
});

afterEach(() => {
  db.close();
  fs.rmSync(paths.dataDir, { recursive: true, force: true });
});

function addModel(name: string, kind: string, detail: Record<string, unknown> = {}): string {
  return modelRepo.create(db, {
    name,
    path: `/models/${name}`,
    kind,
    architecture: 'Qwen2ForCausalLM',
    paramsCount: 1_000_000,
    hiddenSize: 64,
    numLayers: 2,
    vocabSize: 256,
    dtype: 'bfloat16',
    quantization: null,
    detailJson: JSON.stringify(detail),
  });
}

describe('合并前置校验', () => {
  it('未知 adapter 直接报错，不创建任务', async () => {
    await expect(manager.create({ adapterModelId: 'mdl_missing' })).rejects.toThrow(/模型不存在/);
    expect(manager.list()).toHaveLength(0);
  });

  it('非 adapter 模型不允许合并', async () => {
    const baseId = addModel('qwen-base', 'base');
    await expect(manager.create({ adapterModelId: baseId })).rejects.toThrow(/不是 LoRA adapter/);
    expect(manager.list()).toHaveLength(0);
  });

  it('多个基座且 adapter 未记录基座时要求显式选择', async () => {
    addModel('base-a', 'base');
    addModel('base-b', 'base');
    const adapterId = addModel('lora-x', 'lora_adapter', { adapter: { r: 8, alpha: 16, targetModules: [], baseModel: null } });
    await expect(manager.create({ adapterModelId: adapterId })).rejects.toThrow(/无法自动确定基座/);
  });

  it('adapter 记录的基座能唯一匹配时自动采用', async () => {
    addModel('base-a', 'base');
    addModel('base-b', 'base');
    const now = new Date().toISOString();
    db.run(
      `INSERT INTO runtimes (id, kind, distro, label, capabilities_json, created_at, updated_at)
       VALUES ('rt_win','windows',NULL,'Windows',NULL,?,?)`,
      [now, now],
    );
    environmentRepo.create(db, {
      runtimeId: 'rt_win',
      name: 'env-ready',
      rootPath: '/tmp/env',
      hostPath: null,
      pythonVersion: '3.11',
      manager: 'venv',
      status: 'ready',
    });
    const adapterId = addModel('lora-y', 'lora_adapter', {
      adapter: { r: 8, alpha: 16, targetModules: [], baseModel: '/models/base-b' },
    });
    // 基座选定后才会走到 provider 解析；stub 抛出的错误即证明基座阶段已通过
    await expect(manager.create({ adapterModelId: adapterId })).rejects.toThrow(/不应走到 provider/);
  });
});

describe('进度映射', () => {
  it('阶段进度单调递增且 done 为 100', () => {
    const stages = ['starting', 'checked', 'base_loaded', 'adapter_loaded', 'merged', 'saved', 'verified', 'done'];
    const values = stages.map(mergeStageProgress);
    for (let i = 1; i < values.length; i += 1) {
      expect(values[i]!).toBeGreaterThanOrEqual(values[i - 1]!);
    }
    expect(values.at(-1)).toBe(100);
  });

  it('未知阶段返回 0，不夸大进度', () => {
    expect(mergeStageProgress('whatever')).toBe(0);
  });
});
