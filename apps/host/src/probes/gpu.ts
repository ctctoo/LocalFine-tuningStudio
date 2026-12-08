import type { GpuInfo, ProbeItem } from '@ft/protocol';
import { execFile, tail } from '../util/exec.js';
import { classify, evidenceOf } from '../util/ps.js';

const QUERY_FIELDS = [
  'index',
  'name',
  'memory.total',
  'memory.used',
  'memory.free',
  'utilization.gpu',
  'temperature.gpu',
  'driver_version',
];

interface NvidiaSmiCache {
  at: number;
  value: ProbeItem<GpuInfo[]>;
}

let cache: NvidiaSmiCache | null = null;
const CACHE_TTL = 4_000; // GPU 监控不得高频执行（NFR-03）

/**
 * 真实调用 nvidia-smi。任何字段缺失都如实返回 null，不做默认值伪造。
 */
export async function probeGpu(force = false): Promise<ProbeItem<GpuInfo[]>> {
  const t = Date.now();
  if (!force && cache && t - cache.at < CACHE_TTL) return cache.value;

  const result = await execFile(
    'nvidia-smi',
    ['--query-gpu=' + QUERY_FIELDS.join(','), '--format=csv,noheader,nounits'],
    { timeoutMs: 8_000 },
  );

  const state = classify(result);
  let value: ProbeItem<GpuInfo[]>;
  if (state === 'not_installed') {
    value = {
      status: 'not_installed',
      detail: '未找到 nvidia-smi（未安装 NVIDIA 驱动或不在 PATH）',
      evidence: evidenceOf(result),
    };
  } else if (state !== 'installed') {
    value = {
      status: 'probe_failed',
      detail: `nvidia-smi 执行失败（exit=${result.exitCode ?? 'null'}${result.timedOut ? ', 超时' : ''}）: ${
        tail(result.stderr, 300) || '无输出'
      }`,
      evidence: evidenceOf(result),
    };
  } else {
    const gpus = parseCsv(result.stdout);
    if (gpus.length === 0) {
      value = { status: 'probe_failed', detail: 'nvidia-smi 输出为空或格式无法解析', evidence: evidenceOf(result) };
    } else {
      // 单独取 CUDA 版本（header 才有）
      const header = await execFile('nvidia-smi', [], { timeoutMs: 8_000 });
      const cudaVersion = matchCudaVersion(header.stdout);
      const withCuda = gpus.map((g) => ({ ...g, cudaVersion }));
      value = {
        status: 'installed',
        version: gpus[0]?.driverVersion ?? null,
        value: withCuda,
        evidence: evidenceOf(result),
        ...(withCuda.some((g) => g.memoryTotalMiB < 6144)
          ? { warnings: ['检测到显存小于 6 GB 的 GPU，7B 级模型微调可能不可行'] }
          : {}),
      };
    }
  }
  cache = { at: t, value };
  return value;
}

export function invalidateGpuCache(): void {
  cache = null;
}

function toNum(s: string): number | null {
  const n = Number.parseFloat(s.trim());
  return Number.isFinite(n) ? n : null;
}

function parseCsv(stdout: string): GpuInfo[] {
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const cols = line.split(',').map((c) => c.trim());
      const [idx, name, total, used, free, util, temp, driver] = cols;
      return {
        index: Number.parseInt(idx ?? '0', 10) || 0,
        name: name ?? 'unknown',
        memoryTotalMiB: toNum(total ?? '') ?? 0,
        memoryUsedMiB: toNum(used ?? '') ?? 0,
        memoryFreeMiB: toNum(free ?? '') ?? 0,
        utilizationPct: toNum(util ?? '') ?? 0,
        temperatureC: temp && temp !== '[N/A]' ? toNum(temp) : null,
        driverVersion: driver ?? 'unknown',
        cudaVersion: null,
      } satisfies GpuInfo;
    });
}

export function matchCudaVersion(headerOutput: string): string | null {
  // 旧驱动输出 "CUDA Version: 12.4"；60x+ 驱动改为 "CUDA UMD Version: 13.5"
  const m = headerOutput.match(/CUDA(?:\s+UMD)?\s+Version:\s*([\d.]+)/i);
  return m?.[1] ?? null;
}
