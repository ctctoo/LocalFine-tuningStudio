import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { CudaInfo, DependencyInfo, ProbeItem, PythonInterpreter, ToolInfo } from '@ft/protocol';
import { execFile, tail } from '../util/exec.js';
import { classify, evidenceOf } from '../util/ps.js';
import { probeTorchIn } from './python.js';

const UV_CANDIDATES = (): string[] => {
  const out: string[] = [];
  const home = os.homedir();
  const localApp = process.env.LOCALAPPDATA;
  if (process.platform === 'win32') {
    out.push(path.join(home, '.local', 'bin', 'uv.exe'));
    if (localApp) out.push(path.join(localApp, 'uv', 'uv.exe'), path.join(localApp, 'Programs', 'uv', 'uv.exe'));
    out.push(path.join(home, '.cargo', 'bin', 'uv.exe'));
  } else {
    out.push(path.join(home, '.local', 'bin', 'uv'), path.join(home, '.cargo', 'bin', 'uv'));
  }
  return out;
};

export async function probeUv(): Promise<ProbeItem<ToolInfo>> {
  // 先试 PATH
  const viaPath = await execFile('uv', ['--version'], { timeoutMs: 8_000 });
  const state = classify(viaPath);
  if (state === 'installed') {
    return {
      status: 'installed',
      version: extractVersion(viaPath.stdout),
      value: { path: 'uv', version: extractVersion(viaPath.stdout) ?? 'unknown' },
      evidence: evidenceOf(viaPath),
    };
  }

  // 再试常见安装位置（PATH 未刷新是 Windows 上最常见的情况）
  for (const candidate of UV_CANDIDATES()) {
    if (!fs.existsSync(candidate)) continue;
    const r = await execFile(candidate, ['--version'], { timeoutMs: 8_000 });
    if (r.exitCode === 0) {
      return {
        status: 'installed',
        version: extractVersion(r.stdout),
        value: { path: candidate, version: extractVersion(r.stdout) ?? 'unknown' },
        evidence: evidenceOf(r),
      };
    }
  }

  return {
    status: state === 'probe_failed' ? 'probe_failed' : 'not_installed',
    detail:
      state === 'probe_failed'
        ? `uv 执行失败: ${tail(viaPath.stderr, 200) || `exit=${viaPath.exitCode}`}`
        : '未安装 uv（将降级使用 python -m venv + pip）',
    evidence: evidenceOf(viaPath),
  };
}

function extractVersion(s: string): string | null {
  const m = s.match(/(\d+\.\d+\.\d+[\w.\-+]*)/);
  return m?.[1] ?? null;
}

/** CUDA 环境：驱动来自 nvidia-smi，torch 侧信息来自真实 import。 */
export async function probeCuda(
  gpuDriver: string | null,
  gpuCuda: string | null,
  pythons: PythonInterpreter[],
): Promise<{ cuda: ProbeItem<CudaInfo>; deps: DependencyInfo[] }> {
  const started = Date.now();
  const deps: DependencyInfo[] = [];

  const systemPythons = pythons.filter((p) => !p.isVenv).slice(0, 3);
  let torchVersion: string | null = null;
  let torchCuda: boolean | null = null;
  let torchCudaVersion: string | null = null;
  let torchPython: string | null = null;

  for (const py of systemPythons) {
    const t = await probeTorchIn(py.path);
    deps.push({
      name: `torch@${py.majorMinor}`,
      installedVersion: t.version,
      ok: t.installed,
      scope: 'system',
    });
    if (t.installed) {
      torchVersion = t.version;
      torchCuda = t.cuda;
      torchCudaVersion = t.cudaVersion;
      torchPython = py.path;
      for (const pkg of ['transformers', 'peft', 'accelerate', 'bitsandbytes']) {
        const d = await probePackage(py.path, pkg);
        deps.push({ name: pkg, installedVersion: d, ok: d !== null, scope: 'system' });
      }
      break;
    }
  }
  if (!torchVersion && systemPythons.length === 0) {
    deps.push({ name: 'torch', installedVersion: null, ok: false, scope: 'system' });
  }

  if (!gpuDriver) {
    return {
      cuda: {
        status: 'not_installed',
        detail: '未检测到 NVIDIA 驱动（nvidia-smi 不可用）',
        evidence: { command: 'nvidia-smi', exitCode: null, durationMs: Date.now() - started },
      },
      deps,
    };
  }

  const info: CudaInfo = {
    driverVersion: gpuDriver,
    cudaRuntimeVersion: gpuCuda,
    torchCudaAvailable: torchCuda,
    torchVersion,
  };

  const warnings: string[] = [];
  if (torchVersion && torchCuda === false) {
    warnings.push(`已安装 torch ${torchVersion} 但 CUDA 不可用（可能是 CPU 版 wheel）${torchPython ? `，解释器: ${torchPython}` : ''}`);
  }
  if (torchVersion && torchCudaVersion && gpuCuda && torchCudaVersion !== gpuCuda) {
    warnings.push(`torch 编译 CUDA ${torchCudaVersion} 与驱动 CUDA ${gpuCuda} 不一致（通常兼容，但需注意驱动下限）`);
  }

  return {
    cuda: {
      status: 'installed',
      version: gpuCuda ?? gpuDriver,
      value: info,
      detail: torchVersion ? `驱动 ${gpuDriver} / CUDA ${gpuCuda ?? '未知'} / torch ${torchVersion}` : `驱动 ${gpuDriver} / CUDA ${gpuCuda ?? '未知'}（未检测到 torch）`,
      evidence: { command: 'nvidia-smi + python -c import torch', exitCode: 0, durationMs: Date.now() - started },
      ...(warnings.length ? { warnings } : {}),
    },
    deps,
  };
}

export async function probePackage(python: string, pkg: string): Promise<string | null> {
  // 包名经 argv 传入，不拼接进脚本字符串
  const script =
    'import json,sys\nimport importlib.metadata as md\ntry:\n print(json.dumps({"v":md.version(sys.argv[1])}))\nexcept Exception:\n print(json.dumps({"v":None}))';
  const r = await execFile(python, ['-c', script, pkg], { timeoutMs: 15_000 });
  if (r.exitCode !== 0) return null;
  try {
    const d = JSON.parse(r.stdout.trim()) as { v: string | null };
    return d.v;
  } catch {
    return null;
  }
}
