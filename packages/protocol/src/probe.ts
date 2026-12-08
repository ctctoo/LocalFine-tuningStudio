import { z } from 'zod';

/** 探测状态：必须区分"没装"与"命令跑失败"，两者 UI 与修复动作完全不同。 */
export const ProbeStatusSchema = z.enum([
  'not_installed',
  'installed',
  'incompatible',
  'probe_failed',
  'inaccessible',
  'installing',
]);
export type ProbeStatus = z.infer<typeof ProbeStatusSchema>;

export const ProbeEvidenceSchema = z.object({
  command: z.string(),
  args: z.array(z.string()).optional(),
  exitCode: z.number().nullable(),
  durationMs: z.number(),
  stdoutTail: z.string().optional(),
  stderrTail: z.string().optional(),
});
export type ProbeEvidence = z.infer<typeof ProbeEvidenceSchema>;

export interface ProbeItem<T = unknown> {
  status: ProbeStatus;
  version?: string | null;
  value?: T;
  detail?: string;
  evidence?: ProbeEvidence;
  /** 不阻断但需提示的问题 */
  warnings?: string[];
}

export interface OsInfo {
  platform: 'windows-native';
  caption: string;
  version: string;
  build: string;
  arch: string;
  hostname: string;
  totalMemoryBytes: number;
  freeMemoryBytes: number;
  cpuModel: string;
  cpuCores: number;
  isAdmin: boolean;
}

export interface GpuInfo {
  index: number;
  name: string;
  memoryTotalMiB: number;
  memoryUsedMiB: number;
  memoryFreeMiB: number;
  utilizationPct: number;
  temperatureC: number | null;
  driverVersion: string;
  cudaVersion: string | null;
}

export interface PythonInterpreter {
  path: string;
  version: string;
  majorMinor: string;
  source: 'path' | 'launcher' | 'common-dir' | 'workbuddy-bundled';
  isVenv: boolean;
}

export interface ToolInfo {
  path: string;
  version: string;
}

export interface CudaInfo {
  driverVersion: string;
  cudaRuntimeVersion: string | null;
  torchCudaAvailable: boolean | null;
  torchVersion: string | null;
}

export interface DiskInfo {
  mount: string;
  label: string;
  totalBytes: number;
  freeBytes: number;
}

export interface DependencyInfo {
  name: string;
  requiredVersion?: string;
  installedVersion: string | null;
  ok: boolean;
  scope: 'system' | 'environment';
  environmentId?: string;
}

export interface WslDistro {
  name: string;
  isDefault: boolean;
  version: 1 | 2 | null;
  state: string;
}

export interface WslProbe {
  available: ProbeItem<{ distros: WslDistro[] }>;
}

export interface ProbeReport {
  generatedAt: string;
  durationMs: number;
  os: ProbeItem<OsInfo>;
  gpu: ProbeItem<GpuInfo[]>;
  pythons: ProbeItem<PythonInterpreter[]>;
  uv: ProbeItem<ToolInfo>;
  cuda: ProbeItem<CudaInfo>;
  disks: ProbeItem<DiskInfo[]>;
  wsl: WslProbe;
  deps: DependencyInfo[];
  /** 探测过程中非致命的整体性问题 */
  warnings: string[];
}

/** 从版本字符串解析 major.minor，用于兼容性判断（禁止字符串直接比较）。 */
export function parseMajorMinor(version: string | null | undefined): [number, number] | null {
  if (!version) return null;
  const m = version.match(/(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2])];
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.\-+]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.\-+]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}
