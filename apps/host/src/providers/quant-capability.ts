import type { RuntimeToolDTO } from '@ft/protocol';

export type CapabilityLevel = 'yes' | 'conditional' | 'no';

export interface CapabilityEntry {
  level: CapabilityLevel;
  reason?: string;
  evidence?: string;
}

/**
 * QLoRA 可用性判定。
 *
 * 四个状态必须分开，不能用一句"有条件"糊过去：
 *   运行时不可用 / 尚未探测 / 缺 bitsandbytes / 有 bnb 但 CUDA 不可用 / 可用
 * 之前的实现硬编码 conditional，导致装了 bnb 也不变、没装也不说原因。
 */
export function bnb4bitCapability(input: {
  usable: boolean;
  notUsableReason?: string;
  probed: boolean;
  packages: RuntimeToolDTO[] | null | undefined;
  cudaAvailable: boolean | null;
}): CapabilityEntry {
  if (!input.usable) {
    return { level: 'no', reason: input.notUsableReason ?? '运行时不可用' };
  }
  if (!input.probed) {
    return { level: 'conditional', reason: '尚未完成运行时探测' };
  }

  const bnb = input.packages?.find((p) => p.name === 'bitsandbytes');
  if (!bnb || bnb.status !== 'installed') {
    return {
      level: 'no',
      reason: bnb?.detail ?? '环境内未安装 bitsandbytes（QLoRA 的 4bit 量化依赖它）',
    };
  }
  if (input.cudaAvailable !== true) {
    return {
      level: 'no',
      reason: `bitsandbytes ${bnb.version ?? ''} 已安装，但该运行时内 CUDA 不可用`.replace('  ', ' '),
    };
  }
  return { level: 'yes', evidence: `bitsandbytes ${bnb.version ?? 'unknown'} · CUDA 可用` };
}

/** 从宿主的依赖探测结果映射为统一的包列表。 */
export function packagesFromDeps(
  deps: { name: string; installedVersion: string | null }[] | undefined,
): RuntimeToolDTO[] {
  return (deps ?? []).map((d) => ({
    name: d.name,
    status: d.installedVersion ? ('installed' as const) : ('not_installed' as const),
    version: d.installedVersion,
  }));
}
