import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

/**
 * SQLite 访问层（ADR-002）。
 * 用 Node 内置 node:sqlite，避免原生模块 ABI 风险。
 * 所有 SQLite 细节收敛在本文件，未来替换 better-sqlite3 只改这里。
 */

interface RawStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface RawDatabase {
  exec(sql: string): void;
  prepare(sql: string): RawStatement;
  close(): void;
}

interface SqliteModule {
  DatabaseSync: new (file: string) => RawDatabase;
}

export type SqlParam = string | number | bigint | null | Uint8Array;
export type Row = Record<string, unknown>;

export class Db {
  private readonly raw: RawDatabase;

  constructor(file: string) {
    if (file !== ':memory:') {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    let mod: SqliteModule;
    try {
      const require = createRequire(import.meta.url);
      mod = require('node:sqlite') as SqliteModule;
    } catch (e) {
      throw new Error(
        `当前 Node 运行时不支持 node:sqlite（需要 >= 22.13）。原始错误: ${(e as Error).message}`,
      );
    }
    this.raw = new mod.DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode = WAL;');
    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.raw.exec('PRAGMA busy_timeout = 5000;');
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  run(sql: string, params: SqlParam[] = []): { changes: number; lastInsertRowid: number } {
    const r = this.raw.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  get<T = Row>(sql: string, params: SqlParam[] = []): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T = Row>(sql: string, params: SqlParam[] = []): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  transaction<T>(fn: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.raw.exec('COMMIT');
      return out;
    } catch (e) {
      try {
        this.raw.exec('ROLLBACK');
      } catch {
        /* 已回滚 */
      }
      throw e;
    }
  }

  close(): void {
    try {
      this.raw.close();
    } catch {
      /* 忽略重复关闭 */
    }
  }
}
