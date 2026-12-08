/**
 * 能力矩阵：数据驱动，禁止在 UI/业务里硬编码 "if (windows) ... else ..."。
 * Provider 探测后填充，前端据此禁用控件并解释原因（需求 FR-TRAIN-01）。
 */
export const CAPABILITY_IDS = [
  'python_env',
  'torch_cuda_train',
  'bitsandbytes_4bit',
  'flash_attn',
  'llama_factory',
  'long_paths',
  'path_mapping',
  'gpu_monitor',
] as const;

export type CapabilityId = (typeof CAPABILITY_IDS)[number];

export type CapabilityLevel = 'yes' | 'conditional' | 'no';

export interface Capability {
  id: CapabilityId;
  level: CapabilityLevel;
  /** 人类可读原因；level !== 'yes' 时必填 */
  reason?: string;
  /** 支撑该结论的证据（命令输出摘要、检测到的版本） */
  evidence?: string;
}

export interface CapabilityMatrix {
  runtimeId: string;
  computedAt: string;
  capabilities: Capability[];
}

export function capabilityOf(matrix: CapabilityMatrix | null, id: CapabilityId): Capability | null {
  return matrix?.capabilities.find((c) => c.id === id) ?? null;
}

export const CAPABILITY_LABELS: Record<CapabilityId, string> = {
  python_env: 'Python 环境创建',
  torch_cuda_train: 'PyTorch CUDA 训练',
  bitsandbytes_4bit: 'bitsandbytes 4bit (QLoRA)',
  flash_attn: 'flash-attn 加速',
  llama_factory: 'LLaMA-Factory 引擎',
  long_paths: '长路径 (>260 字符)',
  path_mapping: 'Windows ↔ Linux 路径映射',
  gpu_monitor: 'GPU 实时监控',
};
