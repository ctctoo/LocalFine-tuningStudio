import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { assertWithinRoots, isWithin, safeJoin } from './paths.js';
import { FtError } from '@ft/protocol';

const dataDir = path.resolve('C:/data/ft');

describe('isWithin', () => {
  it('接受自身与子路径', () => {
    expect(isWithin(path.join(dataDir, 'a', 'b'), dataDir)).toBe(true);
    expect(isWithin(dataDir, dataDir)).toBe(true);
  });

  it('拒绝父目录与同前缀不同目录', () => {
    expect(isWithin(path.resolve('C:/data'), dataDir)).toBe(false);
    expect(isWithin(path.resolve('C:/data/ft-evil/x'), dataDir)).toBe(false);
  });
});

describe('assertWithinRoots', () => {
  it('允许根内路径', () => {
    const p = assertWithinRoots(path.join(dataDir, 'models', 'x'), { dataDir, extra: [] });
    expect(p.startsWith(dataDir)).toBe(true);
  });

  it('阻止 .. 穿越（关键：resolve 后比较）', () => {
    expect(() => assertWithinRoots(path.join(dataDir, '..', 'windows', 'system32'), { dataDir, extra: [] })).toThrow(FtError);
  });

  it('阻止空路径与 NUL 字符', () => {
    expect(() => assertWithinRoots('', { dataDir, extra: [] })).toThrow(FtError);
    expect(() => assertWithinRoots(`${dataDir}\0evil`, { dataDir, extra: [] })).toThrow(FtError);
  });

  it('支持显式外部根', () => {
    const external = path.resolve('D:/models');
    expect(() => assertWithinRoots(path.join(external, 'qwen'), { dataDir, extra: [external] })).not.toThrow();
  });
});

describe('safeJoin', () => {
  it('拒绝越界拼接', () => {
    expect(() => safeJoin(dataDir, '..', 'other')).toThrow(FtError);
    expect(safeJoin(dataDir, 'envs', 'a')).toContain('envs');
  });
});
