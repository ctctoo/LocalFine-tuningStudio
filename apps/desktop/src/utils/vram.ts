/**
 * 显存估算（近似模型）。
 *
 * 说明：这是工程估算而非精确测量，误差可能达到 ±30% 甚至更高。
 * 因此在 UI 中必须标注"近似值"，并且只用于给出风险等级与调整方向，
 * 不能作为"一定能跑"的承诺（需求 FR-TRAIN-04）。
 */

export type Method = 'lora' | 'qlora' | 'full';

export interface VramInput {
  paramsB: number;
  method: Method;
  seqLen: number;
  batchSize: number;
  gradAccum: number;
  /** 是否启用 gradient checkpointing（默认开，能显著降低激活） */
  gradCheckpoint: boolean;
}

export interface VramEstimate {
  weightsGB: number;
  activationsGB: number;
  stateGB: number;
  overheadGB: number;
  totalGB: number;
  perStepTokens: number;
  assumptions: string[];
}

/** 常见规模模型的近似结构（hidden / layers），用于激活估算。 */
const ARCH_TABLE: { paramsB: number; hidden: number; layers: number }[] = [
  { paramsB: 0.5, hidden: 1024, layers: 24 },
  { paramsB: 1.5, hidden: 2048, layers: 24 },
  { paramsB: 3, hidden: 3072, layers: 28 },
  { paramsB: 7, hidden: 4096, layers: 32 },
  { paramsB: 8, hidden: 4096, layers: 32 },
  { paramsB: 13, hidden: 5120, layers: 40 },
  { paramsB: 32, hidden: 6144, layers: 60 },
  { paramsB: 70, hidden: 8192, layers: 80 },
];

function nearestArch(paramsB: number): { hidden: number; layers: number } {
  let best = ARCH_TABLE[0]!;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const row of ARCH_TABLE) {
    const diff = Math.abs(row.paramsB - paramsB);
    if (diff < bestDiff) {
      best = row;
      bestDiff = diff;
    }
  }
  return { hidden: best.hidden, layers: best.layers };
}

export function estimateVram(input: VramInput): VramEstimate {
  const { paramsB, method, seqLen, batchSize, gradAccum, gradCheckpoint } = input;
  const bytesPerParam = method === 'qlora' ? 0.65 : 2;
  const weightsGB = (paramsB * 1e9 * bytesPerParam) / 1024 ** 3;

  const { hidden, layers } = nearestArch(paramsB);
  const tokens = seqLen * batchSize;
  // 激活近似：tokens * hidden * layers * 2B * 系数
  const activationFactor = gradCheckpoint ? 0.18 : 1.0;
  const activationsGB = (tokens * hidden * layers * 2 * activationFactor) / 1024 ** 3;

  // 优化器状态：LoRA/QLoRA 仅训练少量参数，full 需 16B/参数（fp32 主权重+动量）
  const trainableRatio = method === 'full' ? 1 : 0.004;
  const stateGB = (paramsB * 1e9 * trainableRatio * (method === 'full' ? 16 : 8)) / 1024 ** 3;

  const overheadGB = 0.9; // CUDA context / 碎片
  const totalGB = weightsGB + activationsGB + stateGB + overheadGB;

  return {
    weightsGB,
    activationsGB,
    stateGB,
    overheadGB,
    totalGB,
    perStepTokens: tokens * gradAccum,
    assumptions: [
      method === 'qlora' ? '权重按 4bit NF4 估算' : method === 'lora' ? '权重按 bf16 估算' : '全参数训练按 bf16 权重估算',
      `激活按 hidden=${hidden} / layers=${layers} 近似${gradCheckpoint ? '（已启用 gradient checkpointing）' : ''}`,
      '未计入数据加载与 tokenizer 峰值',
    ],
  };
}

export type RiskLevel = 'ok' | 'tight' | 'over' | 'unknown';

export function riskOf(estimateGB: number, availableMiB: number | null): { level: RiskLevel; ratio: number; advice: string } {
  if (!availableMiB) {
    return { level: 'unknown', ratio: 0, advice: '未检测到可用 GPU 显存，无法评估' };
  }
  const ratio = (estimateGB * 1024) / availableMiB;
  if (ratio <= 0.75) return { level: 'ok', ratio, advice: '显存余量充足' };
  if (ratio <= 1.0) return { level: 'tight', ratio, advice: '处于临界区间，建议降低序列长度或 batch size' };
  return { level: 'over', ratio, advice: '预计不足，需降低序列长度 / 使用 QLoRA / 更换更大显存设备' };
}

export interface PresetValues {
  epochs: number;
  batchSize: number;
  gradAccum: number;
  learningRate: number;
  maxSeqLen: number;
  warmupRatio: number;
  weightDecay: number;
  rank: number;
  alpha: number;
  dropout: number;
}

export const PRESETS: Record<'low_vram' | 'balanced' | 'perf', PresetValues> = {
  low_vram: {
    epochs: 3,
    batchSize: 1,
    gradAccum: 16,
    learningRate: 1e-4,
    maxSeqLen: 1024,
    warmupRatio: 0.03,
    weightDecay: 0,
    rank: 8,
    alpha: 16,
    dropout: 0.05,
  },
  balanced: {
    epochs: 3,
    batchSize: 2,
    gradAccum: 8,
    learningRate: 2e-4,
    maxSeqLen: 2048,
    warmupRatio: 0.03,
    weightDecay: 0,
    rank: 16,
    alpha: 32,
    dropout: 0.05,
  },
  perf: {
    epochs: 3,
    batchSize: 4,
    gradAccum: 4,
    learningRate: 2e-4,
    maxSeqLen: 4096,
    warmupRatio: 0.1,
    weightDecay: 0.01,
    rank: 32,
    alpha: 64,
    dropout: 0.1,
  },
};
