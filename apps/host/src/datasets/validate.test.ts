import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectFormat, detectSchema, parseCsv, normalizeRole, toTurns } from './parse.js';
import { validateFile } from './validate.js';

let dir: string;

const alpaca = (i: number, extra: Record<string, unknown> = {}) => ({
  instruction: `请解释概念 ${i}`,
  input: '',
  output: `这是第 ${i} 条回答，用于测试。`,
  ...extra,
});

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-ds-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('格式与结构识别', () => {
  it('按扩展名识别格式', () => {
    expect(detectFormat('a.jsonl')).toBe('jsonl');
    expect(detectFormat('a.ndjson')).toBe('jsonl');
    expect(detectFormat('a.json')).toBe('json');
    expect(detectFormat('a.csv')).toBe('csv');
    expect(() => detectFormat('a.txt')).toThrow();
  });

  it('识别三种常见组织方式', () => {
    expect(detectSchema({ instruction: 'x', output: 'y' })).toBe('alpaca');
    expect(detectSchema({ conversations: [] })).toBe('sharegpt');
    expect(detectSchema({ messages: [] })).toBe('messages');
    expect(detectSchema({ foo: 1 })).toBe('custom');
  });

  it('角色归一化：sharegpt 的 human/gpt 映射为 user/assistant', () => {
    expect(normalizeRole('human')).toEqual({ role: 'user', valid: true });
    expect(normalizeRole('gpt')).toEqual({ role: 'assistant', valid: true });
    expect(normalizeRole('wizard')).toEqual({ role: 'wizard', valid: false });
  });

  it('alpaca 转 turns：input 非空时拼接到 user 内容', () => {
    const turns = toTurns({ instruction: 'A', input: 'B', output: 'C' }, 'alpaca');
    expect(turns).toEqual([
      { role: 'user', content: 'A\n\nB' },
      { role: 'assistant', content: 'C' },
    ]);
  });

  it('CSV 解析处理引号与内嵌逗号', () => {
    const rows = parseCsv('a,b\n"x,1","he said ""hi"""\n');
    expect(rows).toEqual([
      ['a', 'b'],
      ['x,1', 'he said "hi"'],
    ]);
  });
});

describe('数据集校验', () => {
  it('识别非法 JSON、缺字段、空回复、重复、超长', async () => {
    const file = path.join(dir, 'mixed.jsonl');
    const lines = [
      JSON.stringify(alpaca(1)),
      JSON.stringify(alpaca(2)),
      '{not json}',
      JSON.stringify({ instruction: '缺 output' }),
      JSON.stringify({ instruction: '空回复', input: '', output: '   ' }),
      JSON.stringify(alpaca(1)), // 与第 1 条重复
      JSON.stringify(alpaca(3, { output: 'x'.repeat(20_000) })),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');

    const result = await validateFile(file);
    expect(result.profile.format).toBe('jsonl');
    expect(result.profile.schema).toBe('alpaca');
    expect(result.profile.totalSamples).toBe(7);

    const kinds = result.issues.map((i) => i.kind);
    expect(kinds).toContain('invalid_json');
    expect(kinds).toContain('missing_field');
    expect(kinds).toContain('empty_content');
    expect(kinds).toContain('duplicate');
    expect(kinds).toContain('too_long');

    const invalid = result.issues.find((i) => i.kind === 'invalid_json');
    expect(invalid?.samples).toContain(2); // 第 3 行 → index 2
    expect(result.blockingCount).toBeGreaterThan(0);
  });

  it('sharegpt 数据识别角色异常', async () => {
    const file = path.join(dir, 'sg.jsonl');
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ conversations: [{ from: 'human', value: '你好' }, { from: 'gpt', value: '你好啊' }] }),
        JSON.stringify({ conversations: [{ from: 'human', value: '你好' }, { from: 'wizard', value: '异常角色' }] }),
      ].join('\n') + '\n',
      'utf8',
    );
    const result = await validateFile(file);
    expect(result.profile.schema).toBe('sharegpt');
    const bad = result.issues.find((i) => i.kind === 'bad_role');
    expect(bad?.count).toBe(1);
    expect(bad?.samples).toEqual([1]);
  });

  it('空文件不产生虚假样本数', async () => {
    const file = path.join(dir, 'empty.jsonl');
    fs.writeFileSync(file, '\n\n', 'utf8');
    const result = await validateFile(file);
    expect(result.profile.totalSamples).toBe(0);
    expect(result.blockingCount).toBe(0);
  });

  it('字符长度统计如实反映分布', async () => {
    const file = path.join(dir, 'stats.json');
    const samples = [alpaca(1), alpaca(2), alpaca(3)];
    fs.writeFileSync(file, JSON.stringify(samples), 'utf8');
    const result = await validateFile(file);
    expect(result.profile.totalSamples).toBe(3);
    expect(result.profile.charStats.max).toBeGreaterThan(0);
    expect(result.profile.charStats.p50).toBeGreaterThan(0);
  });
});
