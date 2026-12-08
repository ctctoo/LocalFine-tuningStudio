import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { DatasetFormat, DatasetSchema } from '@ft/protocol';
import { FtError } from '@ft/protocol';

export interface SampleRecord {
  index: number;
  /** 解析成功的对象；失败为 null */
  value: Record<string, unknown> | null;
  error: string | null;
  /** 源文件行号（1-based，便于定位） */
  line: number;
}

export function detectFormat(file: string): DatasetFormat {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.jsonl' || ext === '.ndjson') return 'jsonl';
  if (ext === '.json') return 'json';
  if (ext === '.csv') return 'csv';
  throw new FtError('FT_E3001', `不支持的文件格式: ${ext || '(无扩展名)'}`, '支持 .jsonl / .json / .csv');
}

/** 逐行读取（jsonl 可流式；大文件不整体进内存）。 */
async function* readLines(file: string): AsyncGenerator<{ line: number; text: string }> {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const raw of rl) {
      n += 1;
      let text = raw;
      if (n === 1 && text.charCodeAt(0) === 0xfeff) text = text.slice(1); // BOM
      yield { line: n, text };
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

/** 最小 RFC4180 CSV 解析（支持引号、转义双引号、引号内换行）。 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim() !== '')) rows.push(row);
  }
  return rows;
}

const MAX_JSON_BYTES = 256 * 1024 * 1024;

export async function* iterateSamples(file: string, format: DatasetFormat): AsyncGenerator<SampleRecord> {
  if (!fs.existsSync(file)) throw new FtError('FT_E3001', `文件不存在: ${file}`);

  if (format === 'jsonl') {
    let index = 0;
    for await (const { line, text } of readLines(file)) {
      const trimmed = text.trim();
      if (!trimmed) continue; // 空行不算样本，也不报错
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        yield normalizeRecord(parsed, index, line);
      } catch (e) {
        yield { index, value: null, error: `第 ${line} 行 JSON 解析失败: ${(e as Error).message}`, line };
      }
      index += 1;
    }
    return;
  }

  if (format === 'json') {
    const size = fs.statSync(file).size;
    if (size > MAX_JSON_BYTES) {
      throw new FtError('FT_E3001', `JSON 文件过大（${(size / 1024 ** 2).toFixed(0)} MB）`, '建议转换为 JSONL 以流式处理');
    }
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
      throw new FtError('FT_E3001', `JSON 解析失败: ${(e as Error).message}`);
    }
    const list = Array.isArray(data)
      ? data
      : typeof data === 'object' && data !== null
        ? ((data as Record<string, unknown>).data ?? (data as Record<string, unknown>).samples ?? [data])
        : [];
    let index = 0;
    for (const item of list as unknown[]) {
      yield normalizeRecord(item, index, index + 1);
      index += 1;
    }
    return;
  }

  // csv
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const rows = parseCsv(text);
  if (rows.length === 0) return;
  const header = (rows[0] ?? []).map((h) => h.trim());
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r] as string[];
    const obj: Record<string, unknown> = {};
    header.forEach((key, i) => {
      obj[key || `col_${i}`] = cells[i] ?? '';
    });
    yield { index: r - 1, value: obj, error: null, line: r + 1 };
  }
}

function normalizeRecord(parsed: unknown, index: number, line: number): SampleRecord {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { index, value: null, error: `第 ${line} 行不是 JSON 对象（实际为 ${Array.isArray(parsed) ? 'array' : typeof parsed}）`, line };
  }
  return { index, value: parsed as Record<string, unknown>, error: null, line };
}

/* ------------------------------ schema 识别与归一 ------------------------------ */

export function detectSchema(sample: Record<string, unknown>): DatasetSchema {
  if (Array.isArray(sample.conversations)) return 'sharegpt';
  if (Array.isArray(sample.messages)) return 'messages';
  if (typeof sample.instruction === 'string') return 'alpaca';
  if (typeof sample.question === 'string' && typeof sample.answer === 'string') return 'alpaca';
  return 'custom';
}

export interface Turn {
  role: string;
  content: string;
}

const SHAREGPT_ROLE_MAP: Record<string, string> = {
  human: 'user',
  user: 'user',
  gpt: 'assistant',
  assistant: 'assistant',
  system: 'system',
  observation: 'tool',
  function_call: 'tool',
  tool: 'tool',
};

const VALID_ROLES = new Set(['system', 'user', 'assistant', 'tool']);

export function normalizeRole(raw: string): { role: string; valid: boolean } {
  const key = raw.trim().toLowerCase();
  const mapped = SHAREGPT_ROLE_MAP[key] ?? key;
  return { role: mapped, valid: VALID_ROLES.has(mapped) };
}

/** 归一化为统一的 role/content 视图；无法归一返回 null。 */
export function toTurns(sample: Record<string, unknown>, schema: DatasetSchema): Turn[] | null {
  if (schema === 'sharegpt') {
    const conv = sample.conversations;
    if (!Array.isArray(conv)) return null;
    const turns: Turn[] = [];
    for (const item of conv) {
      if (typeof item !== 'object' || item === null) continue;
      const from = (item as Record<string, unknown>).from ?? (item as Record<string, unknown>).role;
      const value = (item as Record<string, unknown>).value ?? (item as Record<string, unknown>).content;
      if (typeof from !== 'string' || typeof value !== 'string') continue;
      turns.push({ role: normalizeRole(from).role, content: value });
    }
    return turns.length ? turns : null;
  }
  if (schema === 'messages') {
    const msgs = sample.messages;
    if (!Array.isArray(msgs)) return null;
    const turns: Turn[] = [];
    for (const item of msgs) {
      if (typeof item !== 'object' || item === null) continue;
      const role = (item as Record<string, unknown>).role;
      const content = (item as Record<string, unknown>).content;
      if (typeof role !== 'string' || typeof content !== 'string') continue;
      turns.push({ role: normalizeRole(role).role, content });
    }
    return turns.length ? turns : null;
  }
  if (schema === 'alpaca') {
    const instruction = typeof sample.instruction === 'string' ? sample.instruction : String(sample.question ?? '');
    const input = typeof sample.input === 'string' ? sample.input : '';
    const output = typeof sample.output === 'string' ? sample.output : String(sample.answer ?? '');
    const userContent = input.trim() ? `${instruction}\n\n${input}` : instruction;
    const turns: Turn[] = [];
    if (typeof sample.system === 'string' && sample.system.trim()) turns.push({ role: 'system', content: sample.system });
    turns.push({ role: 'user', content: userContent });
    turns.push({ role: 'assistant', content: output });
    return turns;
  }
  return null;
}

export function textOf(turns: Turn[] | null, sample: Record<string, unknown> | null): string {
  if (turns) return turns.map((t) => `${t.role}: ${t.content}`).join('\n');
  if (sample) return Object.values(sample).map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join('\n');
  return '';
}

export function requiredFieldsFor(schema: DatasetSchema): string[][] {
  switch (schema) {
    case 'alpaca':
      return [['instruction', 'question'], ['output', 'answer']];
    case 'sharegpt':
      return [['conversations']];
    case 'messages':
      return [['messages']];
    default:
      return [];
  }
}
