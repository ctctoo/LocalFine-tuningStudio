import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { FtError } from '@ft/protocol';

/** 应用数据根目录；可用 FT_DATA_DIR 覆盖（测试与便携模式）。 */
export function resolveDataDir(): string {
  if (process.env.FT_DATA_DIR) return path.resolve(process.env.FT_DATA_DIR);
  const local = process.env.LOCALAPPDATA;
  if (local) return path.join(local, 'FineTuneStudio');
  return path.join(os.homedir(), '.finetune-studio');
}

export interface AppPaths {
  dataDir: string;
  dbPath: string;
  logsDir: string;
  tasksDir: string;
  envsDir: string;
  modelsDir: string;
  datasetsDir: string;
  exportsDir: string;
  workerDir: string;
  runtimeDir: string;
  lockFile: string;
}

export function buildPaths(dataDir = resolveDataDir()): AppPaths {
  const p = (name: string) => path.join(dataDir, name);
  return {
    dataDir,
    dbPath: p('data/metadata.db'),
    logsDir: p('logs'),
    tasksDir: p('tasks'),
    envsDir: p('environments'),
    modelsDir: p('models'),
    datasetsDir: p('datasets'),
    exportsDir: p('exports'),
    workerDir: p('worker'),
    runtimeDir: p('runtime'),
    lockFile: p('core.lock'),
  };
}

export function ensureDirs(paths: AppPaths): void {
  for (const dir of [
    paths.dataDir,
    path.dirname(paths.dbPath),
    paths.logsDir,
    paths.tasksDir,
    paths.envsDir,
    paths.modelsDir,
    paths.datasetsDir,
    paths.exportsDir,
    paths.runtimeDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/** 允许访问的根目录（安全边界，见 NFR-02）。 */
export interface AllowedRoots {
  dataDir: string;
  /** 用户显式添加的模型/数据集外部目录 */
  extra: string[];
}

const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();

export function isWithin(child: string, parent: string): boolean {
  const c = norm(child);
  const p = norm(parent);
  if (c === p) return true;
  return c.startsWith(p + path.sep) || c.startsWith(p + '/');
}

/**
 * 路径越权校验：拒绝 `..` 穿越与越界访问。
 * 注意：必须先 resolve 再比较，否则 `a/../../etc` 能绕过。
 */
export function assertWithinRoots(target: string, roots: AllowedRoots): string {
  if (typeof target !== 'string' || target.trim() === '') {
    throw new FtError('FT_E9001', '路径为空');
  }
  if (target.includes('\0')) {
    throw new FtError('FT_E9001', '路径含非法字符');
  }
  const resolved = path.resolve(target);
  const all = [roots.dataDir, ...roots.extra];
  if (!all.some((r) => isWithin(resolved, r))) {
    throw new FtError('FT_E9001', `路径越界: ${resolved}`, `允许根: ${all.join(', ')}`);
  }
  return resolved;
}

export function safeJoin(root: string, ...segments: string[]): string {
  const joined = path.resolve(root, ...segments);
  if (!isWithin(joined, root)) {
    throw new FtError('FT_E9001', `路径越界: ${joined}`);
  }
  return joined;
}
