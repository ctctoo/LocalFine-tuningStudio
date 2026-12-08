import crypto from 'node:crypto';
import type { DatasetFormat, DatasetProfile, DatasetSchema, ValidationIssue } from '@ft/protocol';
import { detectFormat, detectSchema, iterateSamples, normalizeRole, requiredFieldsFor, textOf, toTurns } from './parse.js';

export const DEFAULT_MAX_CHARS = 16_000;

export interface ValidateOptions {
  /** 单样本字符上限，超过记为 warn（约等于超长序列） */
  maxChars?: number;
  /** 强制指定 schema，跳过自动识别 */
  forceSchema?: DatasetSchema;
  /** 抽样上限：0 表示全量（默认全量，符合"必须真实校验"） */
  limit?: number;
}

export interface ValidationResult {
  profile: DatasetProfile;
  issues: ValidationIssue[];
  blockingCount: number;
}

interface Accumulator {
  count: number;
  samples: number[];
}

class IssueBag {
  private readonly map = new Map<ValidationIssue['kind'], Accumulator>();

  add(kind: ValidationIssue['kind'], index: number, maxSamples = 20): void {
    const cur = this.map.get(kind) ?? { count: 0, samples: [] };
    cur.count += 1;
    if (cur.samples.length < maxSamples) cur.samples.push(index);
    this.map.set(kind, cur);
  }

  build(maxChars: number): ValidationIssue[] {
    const meta: Record<ValidationIssue['kind'], { severity: ValidationIssue['severity']; message: (n: number) => string }> = {
      invalid_json: { severity: 'error', message: (n) => `${n} 条记录无法解析为 JSON 对象` },
      missing_field: { severity: 'error', message: (n) => `${n} 条记录缺少必需字段` },
      empty_content: { severity: 'error', message: (n) => `${n} 条记录内容为空（指令或回复为空）` },
      bad_role: { severity: 'error', message: (n) => `${n} 条记录包含无法识别的对话角色` },
      duplicate: { severity: 'warn', message: (n) => `${n} 条记录与前面的样本内容重复` },
      too_long: { severity: 'warn', message: (n) => `${n} 条记录超过 ${maxChars} 字符，可能被截断` },
      unparsable: { severity: 'error', message: (n) => `${n} 条记录结构无法归一化为对话` },
    };
    const out: ValidationIssue[] = [];
    for (const [kind, acc] of this.map) {
      const m = meta[kind];
      out.push({ kind, severity: m.severity, count: acc.count, message: m.message(acc.count), samples: acc.samples });
    }
    return out.sort((a, b) => (a.severity === b.severity ? b.count - a.count : a.severity === 'error' ? -1 : 1));
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
  return sorted[idx] ?? 0;
}

/** 第一遍：识别 schema 与字段集（只看前若干条，避免为识别多读一遍大文件）。 */
async function detectSchemaPass(
  file: string,
  format: DatasetFormat,
  force?: DatasetSchema,
): Promise<{ schema: DatasetSchema; fields: string[]; sampled: number }> {
  if (force) {
    const fields = new Set<string>();
    let n = 0;
    for await (const rec of iterateSamples(file, format)) {
      if (rec.value) for (const k of Object.keys(rec.value)) fields.add(k);
      if (++n >= 200) break;
    }
    return { schema: force, fields: [...fields], sampled: n };
  }

  const votes = new Map<DatasetSchema, number>();
  const fields = new Set<string>();
  let sampled = 0;
  for await (const rec of iterateSamples(file, format)) {
    if (rec.value) {
      const s = detectSchema(rec.value);
      votes.set(s, (votes.get(s) ?? 0) + 1);
      for (const k of Object.keys(rec.value)) fields.add(k);
    }
    if (++sampled >= 200) break;
  }
  let best: DatasetSchema = 'custom';
  let bestCount = 0;
  for (const [schema, count] of votes) {
    if (count > bestCount && schema !== 'custom') {
      best = schema;
      bestCount = count;
    }
  }
  return { schema: best, fields: [...fields], sampled };
}

export async function validateFile(file: string, options: ValidateOptions = {}): Promise<ValidationResult> {
  const format = detectFormat(file);
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

  const detected = await detectSchemaPass(file, format, options.forceSchema);
  const schema = detected.schema;

  const bag = new IssueBag();
  const lengths: number[] = [];
  const hashes = new Set<string>();
  let total = 0;
  let valid = 0;

  for await (const rec of iterateSamples(file, format)) {
    total += 1;
    if (options.limit && total > options.limit) break;

    if (!rec.value) {
      bag.add('invalid_json', rec.index);
      continue;
    }

    const sample = rec.value;

    if (schema === 'custom') {
      bag.add('unparsable', rec.index);
      continue;
    }

    // 必需字段
    let missing = false;
    for (const group of requiredFieldsFor(schema)) {
      const ok = group.some((k) => typeof sample[k] === 'string' || Array.isArray(sample[k]));
      if (!ok) {
        missing = true;
        break;
      }
    }
    if (missing) {
      // 缺字段的样本不再重复计入"空内容"，避免一个问题被记两次
      bag.add('missing_field', rec.index);
      continue;
    }

    // 角色合法性（sharegpt / messages）
    if (schema === 'sharegpt' && Array.isArray(sample.conversations)) {
      for (const item of sample.conversations) {
        if (typeof item !== 'object' || item === null) continue;
        const from = (item as Record<string, unknown>).from ?? (item as Record<string, unknown>).role;
        if (typeof from === 'string' && !normalizeRole(from).valid) {
          bag.add('bad_role', rec.index);
          break;
        }
      }
    }
    if (schema === 'messages' && Array.isArray(sample.messages)) {
      for (const item of sample.messages) {
        if (typeof item !== 'object' || item === null) continue;
        const role = (item as Record<string, unknown>).role;
        if (typeof role === 'string' && !normalizeRole(role).valid) {
          bag.add('bad_role', rec.index);
          break;
        }
      }
    }

    const turns = toTurns(sample, schema);
    const text = textOf(turns, sample).trim();

    if (!text) {
      bag.add('empty_content', rec.index);
      continue;
    }

    // 空回复：alpaca 的 output 为空单独算空内容
    if (schema === 'alpaca') {
      const output = String(sample.output ?? sample.answer ?? '').trim();
      if (!output) {
        bag.add('empty_content', rec.index);
        continue;
      }
    }

    lengths.push(text.length);
    if (text.length > maxChars) bag.add('too_long', rec.index);

    const hash = crypto.createHash('sha1').update(text.replace(/\s+/g, ' ')).digest('hex').slice(0, 16);
    if (hashes.has(hash)) bag.add('duplicate', rec.index);
    else hashes.add(hash);

    valid += 1;
  }

  const issues = bag.build(maxChars);
  const blockingCount = issues.filter((i) => i.severity === 'error').reduce((s, i) => s + i.count, 0);
  const sorted = [...lengths].sort((a, b) => a - b);

  const profile: DatasetProfile = {
    format,
    schema,
    totalSamples: total,
    validSamples: valid,
    fields: detected.fields,
    charStats: {
      min: sorted[0] ?? 0,
      max: sorted[sorted.length - 1] ?? 0,
      mean: sorted.length ? Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length) : 0,
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
    },
    detectedAt: new Date().toISOString(),
  };

  return { profile, issues, blockingCount };
}
