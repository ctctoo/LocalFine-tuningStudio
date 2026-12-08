import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ProbeItem, PythonInterpreter } from '@ft/protocol';
import { compareVersions, parseMajorMinor } from '@ft/protocol';
import { execFile } from '../util/exec.js';
import { evidenceOf, mapLimit } from '../util/ps.js';

export const PY_INSPECT_SCRIPT =
  'import sys,json;print(json.dumps({"version":sys.version.split()[0],"exe":sys.executable,"prefix":sys.prefix,"base":sys.base_prefix}))';

interface PyInspect {
  version: string;
  exe: string;
  prefix: string;
  base: string;
}

export async function inspectInterpreter(exe: string, source: PythonInterpreter['source']): Promise<PythonInterpreter | null> {
  const r = await execFile(exe, ['-c', PY_INSPECT_SCRIPT], { timeoutMs: 8_000 });
  if (r.exitCode !== 0 || !r.stdout.trim()) return null;
  try {
    const data = JSON.parse(r.stdout.trim()) as PyInspect;
    const mm = parseMajorMinor(data.version);
    if (!mm) return null;
    return {
      path: data.exe || exe,
      version: data.version,
      majorMinor: `${mm[0]}.${mm[1]}`,
      source,
      isVenv: data.prefix !== data.base,
    };
  } catch {
    return null;
  }
}

function key(p: string): string {
  const r = path.resolve(p).toLowerCase();
  return process.platform === 'win32' ? r.replace(/\\/g, '/') : r;
}

/** 从 py launcher 枚举：`py -0p` 是 Windows 上最可靠的发现手段。 */
async function fromLauncher(): Promise<string[]> {
  if (process.platform !== 'win32') return [];
  const r = await execFile('py', ['-0p'], { timeoutMs: 8_000 });
  if (r.exitCode !== 0) return [];
  return r.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .map((l) => {
      // 形如:  -V:3.12 *        C:\Users\x\AppData\Local\Programs\Python\Python312\python.exe
      const idx = l.toLowerCase().indexOf('python.exe');
      if (idx < 0) return null;
      const start = l.lastIndexOf(' ', idx);
      return l.slice(start + 1).trim();
    })
    .filter((v): v is string => Boolean(v) && fs.existsSync(v as string));
}

async function fromWhere(names: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const name of names) {
    const r = await execFile('where.exe', [name], { timeoutMs: 5_000 });
    if (r.exitCode !== 0) continue;
    for (const line of r.stdout.split(/\r?\n/)) {
      const p = line.trim();
      if (p && /python(3)?(\.exe)?$/i.test(p) && fs.existsSync(p)) out.push(p);
    }
  }
  return out;
}

function fromCommonDirs(): string[] {
  const bases: string[] = [];
  const localApp = process.env.LOCALAPPDATA;
  if (localApp) bases.push(path.join(localApp, 'Programs', 'Python'));
  bases.push('C:\\', 'C:\\Program Files');

  const out: string[] = [];
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!/^Python\d{2,3}$/i.test(entry) && !/^Python3/i.test(entry)) continue;
      const exe = path.join(base, entry, 'python.exe');
      if (fs.existsSync(exe)) out.push(exe);
    }
  }
  return out;
}

/** 无 PATH 依赖的候选收集：launcher + where + 常见目录。 */
export async function discoverPython(): Promise<{ candidates: string[]; results: PythonInterpreter[] }> {
  const raw: { p: string; source: PythonInterpreter['source'] }[] = [];
  for (const p of await fromLauncher()) raw.push({ p, source: 'launcher' });
  for (const p of await fromWhere(process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']))
    raw.push({ p, source: 'path' });
  if (process.platform === 'win32') for (const p of fromCommonDirs()) raw.push({ p, source: 'common-dir' });

  // 去重（同一解释器可能被多路发现）
  const seen = new Set<string>();
  const unique: { p: string; source: PythonInterpreter['source'] }[] = [];
  for (const c of raw) {
    let real = c.p;
    try {
      real = fs.realpathSync.native(c.p);
    } catch {
      /* 保留原路径 */
    }
    const k = key(real);
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push({ p: real, source: c.source });
  }

  const inspected = await mapLimit(unique, 6, async (c) => {
    const info = await inspectInterpreter(c.p, c.source);
    return info;
  });

  const results = inspected.filter((v): v is PythonInterpreter => v !== null && !isBundledRuntime(v.path));
  results.sort((a, b) => {
    if (a.isVenv !== b.isVenv) return a.isVenv ? 1 : -1;
    return compareVersions(b.version, a.version);
  });

  return { candidates: results.map((r) => r.path), results };
}

/** 排除托管型内置运行时（如 WorkBuddy 自带解释器），它不是用户可用训练环境。 */
function isBundledRuntime(p: string): boolean {
  const lower = p.toLowerCase().replace(/\\/g, '/');
  return lower.includes('/.workbuddy/binaries/') || lower.includes('/workbuddy/');
}

export async function probePython(): Promise<ProbeItem<PythonInterpreter[]>> {
  const started = Date.now();
  const { results } = await discoverPython();
  if (results.length === 0) {
    return {
      status: 'not_installed',
      detail: '未发现可用的 Python 解释器（py launcher / PATH / 常见安装目录均未命中）',
      evidence: { command: 'py -0p', exitCode: null, durationMs: Date.now() - started },
    };
  }
  const warnings: string[] = [];
  if (!results.some((r) => !r.isVenv)) warnings.push('仅发现虚拟环境内的 Python，未发现系统级解释器');
  const tooNew = results.filter((r) => {
    const mm = parseMajorMinor(r.version);
    return mm && (mm[0] > 3 || (mm[0] === 3 && mm[1] >= 13));
  });
  if (tooNew.length === results.length) {
    warnings.push('全部解释器版本 ≥ 3.13，bitsandbytes / flash-attn 等 wheel 覆盖不全，建议另装 3.10-3.12');
  }
  return {
    status: 'installed',
    version: results[0]?.version ?? null,
    value: results,
    detail: `发现 ${results.length} 个解释器`,
    evidence: { command: 'py -0p / where python', exitCode: 0, durationMs: Date.now() - started },
    ...(warnings.length ? { warnings } : {}),
  };
}

export async function probeTorchIn(python: string): Promise<{ installed: boolean; version: string | null; cuda: boolean | null; cudaVersion: string | null; stderr: string }> {
  const script =
    'import json\ntry:\n import torch\n print(json.dumps({"version":torch.__version__,"cuda":torch.cuda.is_available(),"cuda_version":torch.version.cuda}))\nexcept Exception as e:\n print(json.dumps({"error":type(e).__name__+": "+str(e)}))';
  const r = await execFile(python, ['-c', script], { timeoutMs: 30_000 });
  const line = r.stdout.trim().split(/\r?\n/).pop() ?? '';
  try {
    const d = JSON.parse(line) as { version?: string; cuda?: boolean; cuda_version?: string | null; error?: string };
    if (d.error) return { installed: false, version: null, cuda: null, cudaVersion: null, stderr: d.error };
    return {
      installed: true,
      version: d.version ?? null,
      cuda: d.cuda ?? null,
      cudaVersion: d.cuda_version ?? null,
      stderr: r.stderr,
    };
  } catch {
    return { installed: false, version: null, cuda: null, cudaVersion: null, stderr: r.stderr || '无法解析 torch 探测输出' };
  }
}

export function hostPythonCandidatesForFallback(): string[] {
  // 探测失败时的兜底清单（仅用于错误提示，不用于伪造结果）
  const out: string[] = [];
  const localApp = process.env.LOCALAPPDATA;
  if (localApp) out.push(path.join(localApp, 'Programs', 'Python', 'Python312', 'python.exe'));
  out.push(path.join(os.homedir(), 'miniconda3', 'python.exe'));
  return out;
}
