import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './driver.js';
import { createLogger } from '../logger.js';

const log = createLogger('store:migrate');

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export function migrationsDir(): string {
  // dev(tsx): src/store/migrations ; dist: dist/store/migrations（构建时复制）
  return path.join(moduleDir, 'migrations');
}

export function loadMigrations(dir = migrationsDir()): Migration[] {
  if (!fs.existsSync(dir)) {
    throw new Error(`迁移目录不存在: ${dir}`);
  }
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort((a, b) => a.localeCompare(b, 'en'));

  return files.map((file) => {
    const m = file.match(/^(\d+)_(.*)\.sql$/);
    if (!m) throw new Error(`迁移文件名非法: ${file}`);
    return {
      version: Number(m[1]),
      name: m[2] ?? file,
      sql: fs.readFileSync(path.join(dir, file), 'utf8'),
    };
  });
}

/** 幂等迁移：已应用的跳过；单个迁移在事务中执行，失败即回滚并中止。 */
export function runMigrations(db: Db, migrations = loadMigrations()): number {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);

  const appliedRows = db.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version');
  const applied = new Set(appliedRows.map((r) => Number(r.version)));

  let count = 0;
  for (const mig of migrations) {
    if (applied.has(mig.version)) continue;
    log.info('applying migration', { version: mig.version, name: mig.name });
    try {
      db.transaction(() => {
        db.exec(mig.sql);
        db.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', [
          mig.version,
          mig.name,
          new Date().toISOString(),
        ]);
      });
      count++;
    } catch (e) {
      throw new Error(`迁移 ${mig.version}_${mig.name} 失败: ${(e as Error).message}`);
    }
  }
  return count;
}

export function currentSchemaVersion(db: Db): number {
  try {
    const row = db.get<{ v: number }>('SELECT MAX(version) AS v FROM schema_migrations');
    return Number(row?.v ?? 0);
  } catch {
    return 0;
  }
}
