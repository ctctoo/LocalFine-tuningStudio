import type { DependencyInfo, ProbeReport } from '@ft/protocol';
import { createLogger } from '../logger.js';
import { probeOs } from './os.js';
import { probeGpu } from './gpu.js';
import { probePython } from './python.js';
import { probeCuda, probeUv } from './tools.js';
import { probeDisks } from './disk.js';
import { probeWsl } from './wsl.js';

const log = createLogger('probes');

export type ProbeScope = 'all' | 'os' | 'gpu' | 'python' | 'wsl' | 'disk';

export class ProbeService {
  private report: ProbeReport | null = null;
  private inflight: Promise<ProbeReport> | null = null;

  get current(): ProbeReport | null {
    return this.report;
  }

  async run(scope: ProbeScope = 'all', onProgress?: (step: string) => void): Promise<ProbeReport> {
    if (this.inflight) return this.inflight;
    this.inflight = this.doRun(scope, onProgress).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async doRun(scope: ProbeScope, onProgress?: (step: string) => void): Promise<ProbeReport> {
    const started = Date.now();
    const warnings: string[] = [];
    const prev = this.report;

    const progress = (s: string) => {
      log.debug('probe step', { step: s });
      onProgress?.(s);
    };

    progress('os');
    const [os, gpu, disks, wsl, uv] = await Promise.all([
      scope === 'all' || scope === 'os' ? probeOs() : Promise.resolve(prev?.os ?? probeOs()),
      scope === 'all' || scope === 'gpu' ? probeGpu(true) : Promise.resolve(prev?.gpu ?? probeGpu(true)),
      scope === 'all' || scope === 'disk' ? probeDisks() : Promise.resolve(prev?.disks ?? probeDisks()),
      scope === 'all' || scope === 'wsl' ? probeWsl() : Promise.resolve(prev?.wsl ?? probeWsl()),
      scope === 'all' || scope === 'python' ? probeUv() : Promise.resolve(prev?.uv ?? probeUv()),
    ]).catch((e: unknown) => {
      throw new Error(`探测失败: ${(e as Error).message}`);
    });

    progress('python');
    const pythons = scope === 'all' || scope === 'python' ? await probePython() : (prev?.pythons ?? (await probePython()));

    progress('cuda');
    const gpuValue = gpu.status === 'installed' ? gpu.value : undefined;
    const driver = gpuValue?.[0]?.driverVersion ?? null;
    const cudaVer = gpuValue?.[0]?.cudaVersion ?? null;
    const { cuda, deps } = await probeCuda(
      driver,
      cudaVer,
      pythons.status === 'installed' ? (pythons.value ?? []) : [],
    );

    // 汇总警告（去重）
    const collect = (items: DependencyInfo | unknown): void => {
      void items;
    };
    collect(deps);
    for (const item of [os, gpu, pythons, uv, cuda, disks, wsl.available]) {
      for (const w of item.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
    }

    const report: ProbeReport = {
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      os,
      gpu,
      pythons,
      uv,
      cuda,
      disks,
      wsl,
      deps,
      warnings,
    };
    this.report = report;
    log.info('probe done', { durationMs: report.durationMs, warnings: warnings.length });
    return report;
  }
}
