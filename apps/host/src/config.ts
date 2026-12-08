import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPaths, resolveDataDir, type AppPaths } from './util/paths.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export interface HostConfig {
  host: string;
  port: number;
  dataDir: string;
  paths: AppPaths;
  workerDir: string;
  /** 显式指定的 Python（跳过自动探测，仅用于开发/CI） */
  pythonOverride: string | null;
  wsToken: string;
  /** 单实例锁 */
  lockFile: string;
}

const WORKER_CANDIDATES = (): string[] => {
  const out: string[] = [];
  if (process.env.FT_WORKER_DIR) out.push(process.env.FT_WORKER_DIR);
  // dev: apps/host/src → ../../.. ; dist: apps/host/dist → ../../..
  out.push(path.resolve(moduleDir, '../../../worker'));
  out.push(path.resolve(moduleDir, '../../../../worker'));
  out.push(path.resolve(process.cwd(), 'worker'));
  return out;
};

export function resolveWorkerDir(): string {
  for (const c of WORKER_CANDIDATES()) {
    if (fs.existsSync(path.join(c, 'run_worker.py'))) return c;
  }
  return WORKER_CANDIDATES()[0] as string;
}

export function loadConfig(): HostConfig {
  const dataDir = resolveDataDir();
  const paths = buildPaths(dataDir);
  const port = Number(process.env.FT_HOST_PORT ?? 7317);
  return {
    host: '127.0.0.1',
    port: Number.isFinite(port) ? port : 7317,
    dataDir,
    paths,
    workerDir: resolveWorkerDir(),
    pythonOverride: process.env.FT_PYTHON ?? null,
    wsToken: process.env.FT_WS_TOKEN ?? randomToken(),
    lockFile: paths.lockFile,
  };
}

function randomToken(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString('base64url');
}
