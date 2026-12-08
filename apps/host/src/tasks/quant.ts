import { FtError } from '@ft/protocol';

export type QuantType = 'nf4' | 'fp4';
export type ComputeDtype = 'bfloat16' | 'float16' | 'float32';

export interface QuantOptions {
  quantType: QuantType;
  doubleQuant: boolean;
  computeDtype: ComputeDtype;
}

const QUANT_TYPES: QuantType[] = ['nf4', 'fp4'];
const COMPUTE_DTYPES: ComputeDtype[] = ['bfloat16', 'float16', 'float32'];

/**
 * 量化参数归一化。
 *
 * 只在 qlora 下有意义：lora 传入 quant 会被丢弃（而不是静默带上，
 * 否则会得到"配置写着 4bit、实际按 bf16 训练"的假记录）。
 * 取值非法时直接报错，不做"猜一个合理值"的兜底——量化类型错了，
 * 显存与精度都会偏离预期，越早失败越好。
 */
export function normalizeQuant(method: 'lora' | 'qlora', raw?: unknown): QuantOptions | null {
  if (method !== 'qlora') return null;
  const input = (raw ?? {}) as Record<string, unknown>;

  const quantType = String(input.quantType ?? 'nf4') as QuantType;
  if (!QUANT_TYPES.includes(quantType)) {
    throw new FtError('FT_E2002', `量化类型不支持: ${String(input.quantType)}`, '可选 nf4 / fp4');
  }

  const computeDtype = String(input.computeDtype ?? 'bfloat16') as ComputeDtype;
  if (!COMPUTE_DTYPES.includes(computeDtype)) {
    throw new FtError('FT_E2002', `计算精度不支持: ${String(input.computeDtype)}`, '可选 bfloat16 / float16 / float32');
  }

  return {
    quantType,
    doubleQuant: input.doubleQuant === undefined ? true : Boolean(input.doubleQuant),
    computeDtype,
  };
}

/** 配置指纹用的稳定表示：未启用量化时返回 null，避免 lora 任务因为多余字段被判为不同配置。 */
export function quantForFingerprint(quant: QuantOptions | null): QuantOptions | null {
  return quant ? { ...quant } : null;
}

/** 人类可读摘要，用于日志与任务详情。 */
export function describeQuant(quant: QuantOptions | null): string {
  if (!quant) return 'bf16 权重（未量化）';
  return `4bit ${quant.quantType.toUpperCase()}${quant.doubleQuant ? ' + double quant' : ''} · compute ${quant.computeDtype}`;
}

export interface FingerprintParts {
  modelId: string;
  datasetVersionId: string;
  method: string;
  base: unknown;
  lora: unknown;
  quant: QuantOptions | null;
}

/**
 * 配置指纹的规范文本（由调用方做 hash）。
 * 抽成纯函数是为了能被测试直接验证：改了量化参数却不改指纹，
 * 会让两条不同配置共用同一条 training_configs 记录。
 */
export function fingerprintSource(parts: FingerprintParts): string {
  return JSON.stringify({
    m: parts.modelId,
    d: parts.datasetVersionId,
    method: parts.method,
    base: parts.base,
    lora: parts.lora,
    quant: parts.quant,
  });
}
