import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { CapabilityMatrix, ProbeReport, RuntimeDTO } from '@ft/protocol';
import { parseMajorMinor } from '@ft/protocol';
import { execFile, type ExecResult } from '../util/exec.js';
import { probePackage } from '../probes/tools.js';
import {
  buildMatrix,
  type ExecSpec,
  type RuntimeFs,
  type RuntimeProbe,
  type RuntimeProvider,
  type RuntimeTool,
  type SpawnSpec,
} from './types.js';
import { bnb4bitCapability, packagesFromDeps } from './quant-capability.js';

/**
 * Windows 原生 Provider。
 * 注意：这是次要路径——绝大多数真实训练在 WSL 中进行（CUDA/bitsandbytes/编译工具链更可靠）。
 * 保留它用于无 WSL 的机器与快速冒烟。
 */
export class WindowsProvider implements RuntimeProvider {
  readonly id = 'rt_win';
  readonly kind = 'windows-native' as const;
  readonly label = 'Windows 原生';
  readonly distro = null;

  constructor(
    readonly available: boolean,
    readonly detail?: string,
  ) {}

  async exec(spec: ExecSpec): Promise<ExecResult> {
    return execFile(spec.command, spec.args, {
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}),
      ...(spec.env ? { env: spec.env } : {}),
      ...(spec.input !== undefined ? { input: spec.input } : {}),
    });
  }

  spawn(spec: SpawnSpec): ChildProcess {
    return spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...(spec.env ?? {}) },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  /* --------------------------------- FS ops -------------------------------- */

  async exists(target: string): Promise<boolean> {
    return fs.existsSync(target);
  }

  async isDirEmpty(target: string): Promise<boolean | null> {
    try {
      if (!fs.existsSync(target)) return true;
      return fs.readdirSync(target).length === 0;
    } catch {
      return null;
    }
  }

  async mkdirp(target: string): Promise<void> {
    fs.mkdirSync(target, { recursive: true });
  }

  async remove(target: string): Promise<void> {
    fs.rmSync(target, { recursive: true, force: true });
  }

  async readText(target: string, maxBytes = 1024 * 1024): Promise<string | null> {
    try {
      const fd = fs.openSync(target, 'r');
      try {
        const buf = Buffer.alloc(maxBytes);
        const read = fs.readSync(fd, buf, 0, maxBytes, 0);
        return buf.subarray(0, read).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  async list(target: string): Promise<string[]> {
    try {
      return fs.readdirSync(target);
    } catch {
      return [];
    }
  }

  /* -------------------------------- probing -------------------------------- */

  async probeRuntime(hostProbe: ProbeReport): Promise<RuntimeProbe> {
    const warnings: string[] = [];
    const pythons = (hostProbe.pythons.value ?? [])
      .filter((p) => !p.isVenv)
      .map((p) => ({ path: p.path, version: p.version, majorMinor: p.majorMinor }));

    const uv: RuntimeTool = {
      name: 'uv',
      status: hostProbe.uv.status === 'installed' ? 'installed' : hostProbe.uv.status === 'probe_failed' ? 'probe_failed' : 'not_installed',
      version: hostProbe.uv.version ?? null,
      ...(hostProbe.uv.value?.path ? { path: hostProbe.uv.value.path } : {}),
      ...(hostProbe.uv.detail ? { detail: hostProbe.uv.detail } : {}),
    };

    let pip: RuntimeTool = { name: 'pip', status: 'not_installed', version: null };
    if (pythons[0]) {
      const r = await execFile(pythons[0].path, ['-m', 'pip', '--version'], { timeoutMs: 20_000 });
      if (r.exitCode === 0) {
        pip = { name: 'pip', status: 'installed', version: r.stdout.split(' ')[1] ?? null };
      } else {
        pip = { name: 'pip', status: 'not_installed', version: null, detail: 'pip 不可用' };
      }
    }

    const torchVersion = hostProbe.cuda.value?.torchVersion ?? null;
    const torch: RuntimeProbe['torch'] = {
      name: 'torch',
      status: torchVersion ? 'installed' : 'not_installed',
      version: torchVersion,
      cudaAvailable: hostProbe.cuda.value?.torchCudaAvailable ?? null,
      cudaVersion: hostProbe.cuda.value?.cudaRuntimeVersion ?? null,
      ...(torchVersion ? {} : { detail: '系统解释器内未安装 torch' }),
    };

    const engines: RuntimeTool[] = [];
    if (pythons[0]) {
      const v = await probePackage(pythons[0].path, 'llamafactory');
      engines.push({ name: 'llama-factory', status: v ? 'installed' : 'not_installed', version: v });
    }

    const gpu = hostProbe.gpu.value?.[0] ?? null;
    if (!gpu) warnings.push('未检测到 NVIDIA GPU');
    if (torchVersion && torch.cudaAvailable === false) warnings.push('torch 已安装但 CUDA 不可用（可能是 CPU 版 wheel）');

    return {
      runtimeId: this.id,
      probedAt: new Date().toISOString(),
      distro: null,
      status: 'ok',
      pythons,
      uv,
      pip,
      torch,
      engines,
      packages: packagesFromDeps(hostProbe.deps),
      gpu: gpu ? { name: gpu.name, memoryTotalMiB: gpu.memoryTotalMiB } : null,
      home: os.homedir(),
      warnings,
    };
  }

  /* --------------------------------- paths --------------------------------- */

  toHostPath(runtimePath: string): string {
    return runtimePath;
  }

  toFsPath(runtimePath: string): string {
    return runtimePath;
  }

  toRuntimePath(hostPath: string): string {
    return hostPath;
  }

  venvPython(rootPath: string): string {
    return path.join(rootPath, 'Scripts', 'python.exe');
  }

  defaultEnvRoot(envsRootAmbient: string, _home: string | null, name: string): string {
    return path.join(envsRootAmbient, name);
  }

  /* ------------------------------ capabilities ----------------------------- */

  capabilities(probe: ProbeReport, runtimeProbe: RuntimeProbe | null): CapabilityMatrix {
    const pyOk = (runtimeProbe?.pythons.length ?? 0) > 0 || probe.pythons.status === 'installed';
    const gpuOk = probe.gpu.status === 'installed' && (probe.gpu.value?.length ?? 0) > 0;
    const torchOk = runtimeProbe?.torch.cudaAvailable === true;
    const engineOk = runtimeProbe?.engines.some((e) => e.name === 'llama-factory' && e.status === 'installed') ?? false;

    const entries: Parameters<typeof buildMatrix>[1] = [
      {
        id: 'python_env',
        level: pyOk ? 'yes' : 'no',
        ...(pyOk ? { evidence: `${runtimeProbe?.pythons.length ?? 0} 个系统解释器` } : { reason: '未发现可用的 Python 解释器' }),
      },
      {
        id: 'torch_cuda_train',
        level: gpuOk && torchOk ? 'yes' : gpuOk ? 'conditional' : 'no',
        ...(gpuOk && torchOk
          ? { evidence: `torch ${runtimeProbe?.torch.version ?? ''} / CUDA ${runtimeProbe?.torch.cudaVersion ?? ''}` }
          : { reason: !gpuOk ? '未检测到 NVIDIA GPU 或驱动' : 'GPU 可用但解释器内没有 CUDA 版 torch' }),
      },
      {
        id: 'bitsandbytes_4bit',
        ...bnb4bitCapability({
          usable: this.available,
          ...(this.detail ? { notUsableReason: this.detail } : {}),
          probed: runtimeProbe?.status === 'ok',
          packages: runtimeProbe?.packages ?? packagesFromDeps(probe.deps),
          cudaAvailable: runtimeProbe?.torch.cudaAvailable ?? null,
        }),
      },
      {
        id: 'flash_attn',
        level: 'no',
        reason: 'flash-attn 通常不提供 Windows 预编译 wheel',
      },
      {
        id: 'llama_factory',
        level: engineOk ? 'yes' : 'conditional',
        ...(engineOk
          ? { evidence: runtimeProbe?.engines.find((e) => e.name === 'llama-factory')?.version ?? '' }
          : { reason: '引擎未安装：需要在环境中安装 llamafactory' }),
      },
      { id: 'long_paths', level: 'conditional', reason: '超长路径需启用系统长路径支持' },
      { id: 'path_mapping', level: 'no', reason: 'Windows 原生无跨系统路径映射需求' },
      {
        id: 'gpu_monitor',
        level: gpuOk ? 'yes' : 'no',
        ...(gpuOk ? { evidence: 'nvidia-smi 可用' } : { reason: 'nvidia-smi 不可用' }),
      },
    ];

    return buildMatrix(this.id, entries);
  }

  toDTO(matrix: CapabilityMatrix | null): RuntimeDTO {
    return {
      id: this.id,
      kind: this.kind,
      distro: null,
      label: this.label,
      available: this.available,
      ...(this.detail ? { detail: this.detail } : {}),
      capabilityMatrix: matrix,
    };
  }
}

export type { RuntimeFs };
