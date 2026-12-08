import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { CapabilityMatrix, ProbeReport, RuntimeDTO, WslDistro } from '@ft/protocol';
import { execFile, type ExecResult } from '../util/exec.js';
import {
  buildMatrix,
  type ExecSpec,
  type RuntimeProbe,
  type RuntimeProvider,
  type RuntimeTool,
  type SpawnSpec,
} from './types.js';
import { bnb4bitCapability } from './quant-capability.js';

const WSL_MNT = '/mnt/';

/** 宿主 Windows 路径 → WSL Linux 路径。不可映射返回 null（不伪造结果）。 */
export function winPathToWsl(winPath: string): string | null {
  if (typeof winPath !== 'string' || winPath.trim() === '') return null;
  const m = winPath.match(/^([a-zA-Z]):[\\/](.*)$/);
  if (!m || !m[1]) return null;
  const drive = m[1].toLowerCase();
  const rest = (m[2] ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  return `/mnt/${drive}/${rest}`.replace(/\/+$/, '') || `/mnt/${drive}`;
}

/** WSL Linux 路径 → 宿主 Windows 路径。仅 /mnt/<盘>/ 前缀可逆，其余返回 null。 */
export function wslPathToWin(linuxPath: string): string | null {
  if (typeof linuxPath !== 'string') return null;
  if (!linuxPath.startsWith(WSL_MNT)) return null;
  const m = linuxPath.match(/^\/mnt\/([a-zA-Z])\/?([\s\S]*)$/);
  if (!m || !m[1]) return null;
  const letter = m[1].toUpperCase();
  const rest = (m[2] ?? '').replace(/\//g, '\\');
  return rest ? `${letter}:\\${rest}` : `${letter}:\\`;
}

export function isReversibleWslPath(linuxPath: string): boolean {
  return wslPathToWin(linuxPath) !== null;
}

/** WSL 发行版是否可作为训练运行时：需 WSL2，且不在安装中/卸载中。 */
export function isDistroUsable(d: WslDistro): { usable: boolean; reason?: string } {
  if (d.version === 1) return { usable: false, reason: 'WSL1 不支持 GPU 透传，需升级为 WSL2' };
  if (d.version === null) return { usable: false, reason: '无法确定 WSL 版本' };
  const state = d.state.toLowerCase();
  if (state.includes('install')) return { usable: false, reason: `发行版状态为 ${d.state}` };
  // Stopped 是可用的：wsl.exe 会在首次调用时自动启动
  return { usable: true };
}

/** 构造 `wsl.exe -d <distro> [--cd <dir>] -- <cmd...>` 参数数组（永不经过 shell）。 */
export function buildWslArgs(distro: string, command: string, args: string[], cwd?: string | null): string[] {
  const out = ['-d', distro];
  if (cwd && cwd.startsWith('/')) out.push('--cd', cwd);
  out.push('--', command, ...args);
  return out;
}

export class WslProvider implements RuntimeProvider {
  readonly kind = 'wsl' as const;
  readonly label: string;
  readonly id: string;

  constructor(
    readonly distroInfo: WslDistro,
    readonly available: boolean,
    readonly detail?: string,
  ) {
    this.id = `rt_wsl:${distroInfo.name}`;
    this.label = `WSL · ${distroInfo.name}`;
  }

  get distro(): string {
    return this.distroInfo.name;
  }

  /* --------------------------------- exec ---------------------------------- */

  async exec(spec: ExecSpec): Promise<ExecResult> {
    const cwd = spec.cwd ? this.toRuntimePath(spec.cwd) ?? (spec.cwd.startsWith('/') ? spec.cwd : null) : null;
    const envPairs = spec.env ? Object.entries(spec.env).map(([k, v]) => `${k}=${v}`) : [];
    const command = envPairs.length > 0 ? 'env' : spec.command;
    const args = envPairs.length > 0 ? [...envPairs, spec.command, ...spec.args] : spec.args;
    const wslArgs = buildWslArgs(this.distro, command, args, cwd);
    return execFile('wsl.exe', wslArgs, {
      ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}),
      ...(spec.input !== undefined ? { input: spec.input } : {}),
    });
  }

  spawn(spec: SpawnSpec): ChildProcess {
    const envPairs = spec.env ? Object.entries(spec.env).map(([k, v]) => `${k}=${v}`) : [];
    const command = envPairs.length > 0 ? 'env' : spec.command;
    const args = envPairs.length > 0 ? [...envPairs, spec.command, ...spec.args] : spec.args;
    const cwd = spec.cwd ? this.toRuntimePath(spec.cwd) ?? null : null;
    const wslArgs = buildWslArgs(this.distro, command, args, cwd);
    return spawn('wsl.exe', wslArgs, {
      env: process.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  /* --------------------------------- FS ops -------------------------------- */
  // 全部通过发行版内的命令执行；路径以 argv 传入常量脚本的 $1，避免拼接与转义问题。

  // 注意：不要用 `sh -c '... "$1"' _ <path>` —— wsl.exe 会吞掉占位参数 `_`，
  // 导致 $1 为空、判定恒为 false（实测踩过）。全部改用「命令 + 直接参数」的形式。
  async exists(target: string): Promise<boolean> {
    const r = await this.exec({ command: 'test', args: ['-e', target], timeoutMs: 20_000 });
    return r.exitCode === 0;
  }

  async isDirEmpty(target: string): Promise<boolean | null> {
    const r = await this.exec({ command: 'ls', args: ['-A', target], timeoutMs: 20_000 });
    if (r.exitCode !== 0) return true; // 目录不存在等同"空"
    if (r.exitCode === 0) return r.stdout.trim() === '';
    return null;
  }

  async mkdirp(target: string): Promise<void> {
    await this.exec({ command: 'mkdir', args: ['-p', target], timeoutMs: 20_000 });
  }

  async remove(target: string): Promise<void> {
    // 防御：绝不接受空路径或根路径
    if (!target || target === '/' || target.trim() === '') return;
    await this.exec({ command: 'rm', args: ['-rf', target], timeoutMs: 120_000 });
  }

  async readText(target: string, maxBytes = 1024 * 1024): Promise<string | null> {
    const r = await this.exec({
      command: 'head',
      args: ['-c', String(maxBytes), target],
      timeoutMs: 30_000,
    });
    return r.exitCode === 0 ? r.stdout : null;
  }

  async list(target: string): Promise<string[]> {
    const r = await this.exec({ command: 'ls', args: ['-1', target], timeoutMs: 20_000 });
    if (r.exitCode !== 0) return [];
    return r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }

  /* -------------------------------- probing -------------------------------- */

  async probeRuntime(hostProbe: ProbeReport): Promise<RuntimeProbe> {
    const warnings: string[] = [];
    const probedAt = new Date().toISOString();

    const homeRes = await this.exec({ command: 'sh', args: ['-c', 'printf %s "$HOME"'], timeoutMs: 20_000 });
    const home = homeRes.exitCode === 0 ? homeRes.stdout.trim() || null : null;
    // 探测命令本身跑不起来时，后续字段为空是"未知"而非"没有"
    const probeFailed = homeRes.exitCode !== 0;
    const failureReason = probeFailed
      ? `无法在发行版内执行命令（${homeRes.spawnError ?? (homeRes.timedOut ? 'timeout' : `exit=${homeRes.exitCode}`)}）：${(homeRes.stderr || '').trim().slice(0, 160) || '无输出'}`
      : undefined;
    if (!home) warnings.push('无法解析发行版内 $HOME，环境将落在数据目录的 /mnt 映射路径下');

    // Python 枚举（发行版内）
    const pythons: RuntimeProbe['pythons'] = [];
    for (const candidate of ['python3', 'python']) {
      const r = await this.exec({
        command: candidate,
        args: [
          '-c',
          'import sys,json;print(json.dumps({"v":sys.version.split()[0],"exe":sys.executable,"mm":"%d.%d"%sys.version_info[:2]}))',
        ],
        timeoutMs: 25_000,
      });
      if (r.exitCode !== 0) continue;
      try {
        const d = JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? '{}') as { v: string; exe: string; mm: string };
        if (!pythons.some((p) => p.path === d.exe)) pythons.push({ path: d.exe, version: d.v, majorMinor: d.mm });
      } catch {
        /* 输出异常则跳过 */
      }
    }
    if (pythons.length === 0) warnings.push('发行版内未找到 python3');

    const first = pythons[0];

    // uv：非登录 shell 不会加载 profile，~/.local/bin 不在 PATH 上，需显式探测
    let uv: RuntimeTool = { name: 'uv', status: 'not_installed', version: null, detail: 'uv 未安装（可用 venv 降级）' };
    const uvViaPath = await this.exec({ command: 'uv', args: ['--version'], timeoutMs: 20_000 });
    if (uvViaPath.exitCode === 0) {
      uv = { name: 'uv', status: 'installed', version: matchVersion(uvViaPath.stdout), path: 'uv' };
    } else if (home) {
      for (const candidate of [`${home}/.local/bin/uv`, `${home}/.cargo/bin/uv`, '/usr/local/bin/uv']) {
        const r = await this.exec({ command: candidate, args: ['--version'], timeoutMs: 20_000 });
        if (r.exitCode === 0) {
          uv = { name: 'uv', status: 'installed', version: matchVersion(r.stdout), path: candidate };
          break;
        }
      }
    }

    // pip
    let pip: RuntimeTool = { name: 'pip', status: 'not_installed', version: null };
    if (first) {
      const r = await this.exec({ command: first.path, args: ['-m', 'pip', '--version'], timeoutMs: 30_000 });
      if (r.exitCode === 0) pip = { name: 'pip', status: 'installed', version: r.stdout.split(' ')[1] ?? null };
      else pip = { name: 'pip', status: 'not_installed', version: null, detail: 'pip 不可用' };
    }

    // torch / CUDA
    let torch: RuntimeProbe['torch'] = {
      name: 'torch',
      status: 'not_installed',
      version: null,
      cudaAvailable: null,
      cudaVersion: null,
      ...(first ? {} : { detail: '无解释器可探测' }),
    };
    if (first) {
      const r = await this.exec({
        command: first.path,
        args: [
          '-c',
          'import json\ntry:\n import torch\n print(json.dumps({"v":torch.__version__,"cuda":torch.cuda.is_available(),"cv":torch.version.cuda,"name":torch.cuda.get_device_name(0) if torch.cuda.is_available() else None}))\nexcept Exception as e:\n print(json.dumps({"error":type(e).__name__}))',
        ],
        timeoutMs: 90_000,
      });
      const parsed = safeJson<{ v?: string; cuda?: boolean; cv?: string | null; name?: string | null; error?: string }>(r.stdout);
      if (parsed && !parsed.error) {
        torch = {
          name: 'torch',
          status: 'installed',
          version: parsed.v ?? null,
          cudaAvailable: parsed.cuda ?? null,
          cudaVersion: parsed.cv ?? null,
        };
        if (parsed.cuda === false) warnings.push('发行版内 torch 已安装但 CUDA 不可用（GPU 透传需宿主驱动 + WSL2）');
      } else if (parsed?.error) {
        torch = { ...torch, detail: `import torch 失败: ${parsed.error}` };
      }
    }

    // 训练引擎
    const engines: RuntimeTool[] = [];
    if (first) {
      const r = await this.exec({
        command: first.path,
        args: [
          '-c',
          'import json,sys\nimport importlib.metadata as md\ntry:\n print(json.dumps({"v":md.version("llamafactory")}))\nexcept Exception:\n print(json.dumps({"v":None}))',
        ],
        timeoutMs: 30_000,
      });
      const v = safeJson<{ v: string | null }>(r.stdout)?.v ?? null;
      engines.push({ name: 'llama-factory', status: v ? 'installed' : 'not_installed', version: v });
    }

    // 可选依赖：能力矩阵据此判定 QLoRA / 加速库是否真的可用
    let packages: RuntimeTool[] = [];
    if (first) {
      // 用数组拼接而不是转义字符串：一行写错就会得到语法错误且被静默当成"没装"
      const probeScript = [
        'import json',
        'import importlib.metadata as md',
        'out = {}',
        'for name in ("bitsandbytes", "accelerate", "trl"):',
        '    try:',
        '        out[name] = md.version(name)',
        '    except Exception:',
        '        out[name] = None',
        'print(json.dumps(out))',
      ].join('\n');
      const r = await this.exec({ command: first.path, args: ['-c', probeScript], timeoutMs: 30_000 });
      const parsed = safeJson<Record<string, string | null>>(r.stdout);
      packages = Object.entries(parsed ?? {}).map(([name, version]) => ({
        name,
        status: version ? ('installed' as const) : ('not_installed' as const),
        version: version ?? null,
      }));
    }

    // 发行版内 GPU 可见性
    const gpuRes = await this.exec({
      command: 'nvidia-smi',
      args: ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      timeoutMs: 20_000,
    });
    let gpu: RuntimeProbe['gpu'] = null;
    if (gpuRes.exitCode === 0 && gpuRes.stdout.trim()) {
      const [name, mem] = gpuRes.stdout.trim().split(',').map((s) => s.trim());
      gpu = { name: name ?? 'unknown', memoryTotalMiB: Number.parseInt(mem ?? '0', 10) || 0 };
    } else if (hostProbe.gpu.value?.[0]) {
      gpu = { name: hostProbe.gpu.value[0].name, memoryTotalMiB: hostProbe.gpu.value[0].memoryTotalMiB };
      warnings.push('发行版内 nvidia-smi 不可用，GPU 信息取自宿主（训练前需确认透传）');
    }

    if (probeFailed) {
      warnings.length = 0;
      warnings.push(failureReason ?? '运行时探测失败');
    }

    return {
      runtimeId: this.id,
      probedAt,
      distro: this.distro,
      status: probeFailed ? 'failed' : 'ok',
      ...(failureReason ? { failureReason } : {}),
      pythons,
      uv,
      pip,
      torch,
      engines,
      packages,
      gpu,
      home,
      warnings,
    };
  }

  /* --------------------------------- paths --------------------------------- */

  toHostPath(runtimePath: string): string | null {
    return wslPathToWin(runtimePath);
  }

  /** 任意 Linux 路径 → \\wsl.localhost\<distro>\...，仅用于只读静态检查 */
  toFsPath(runtimePath: string): string | null {
    if (typeof runtimePath !== 'string' || !runtimePath.startsWith('/')) return null;
    const win = wslPathToWin(runtimePath);
    if (win) return win;
    // 用 charCode 拼反斜杠：模板字符串里的 \\ 只会得到一个字符，容易写错
    const bs = String.fromCharCode(92);
    const rel = runtimePath.replace(/^\/+/, '').replace(/\//g, bs);
    return `${bs}${bs}wsl.localhost${bs}${this.distroInfo.name}${bs}${rel}`;
  }

  toRuntimePath(hostPath: string): string | null {
    if (hostPath.startsWith('/')) return hostPath;
    return winPathToWsl(hostPath);
  }

  venvPython(rootPath: string): string {
    return path.posix.join(rootPath, 'bin', 'python');
  }

  defaultEnvRoot(envsRootAmbient: string, home: string | null, name: string): string {
    // 训练环境优先放在发行版内部（ext4）：避免 /mnt 的 9p 开销与 inode 语义差异
    if (home) return path.posix.join(home, '.finetune-studio', 'environments', name);
    const mapped = this.toRuntimePath(envsRootAmbient);
    return mapped ? path.posix.join(mapped, name) : `/tmp/finetune-studio/${name}`;
  }

  /* ------------------------------ capabilities ----------------------------- */

  capabilities(probe: ProbeReport, runtimeProbe: RuntimeProbe | null): CapabilityMatrix {
    const usable = this.available;
    // 未探测 ≠ 不存在。没有 probe 时只能说"不知道"，不能断言"缺少 python3"。
    const probed = runtimeProbe?.status === 'ok';
    const pyOk = (runtimeProbe?.pythons.length ?? 0) > 0;
    const torchOk = runtimeProbe?.torch.cudaAvailable === true;
    const engine = runtimeProbe?.engines.find((e) => e.name === 'llama-factory');
    const engineOk = engine?.status === 'installed';
    const gpuOk = Boolean(runtimeProbe?.gpu) || probe.gpu.status === 'installed';
    const unknown = '尚未完成运行时探测（需在发行版内执行探测命令）';

    const notUsable = { reason: this.detail ?? 'WSL 发行版不可用' };

    const entries: Parameters<typeof buildMatrix>[1] = [
      {
        id: 'python_env',
        level: usable && pyOk ? 'yes' : usable ? 'conditional' : 'no',
        ...(usable && pyOk
          ? { evidence: `${runtimeProbe?.pythons.length} 个解释器：${runtimeProbe?.pythons.map((p) => p.version).join(' / ')}` }
          : usable
            ? { reason: probed ? '发行版内缺少 python3' : unknown }
            : notUsable),
      },
      {
        id: 'torch_cuda_train',
        level: usable && torchOk ? 'yes' : usable && gpuOk ? 'conditional' : 'no',
        ...(usable && torchOk
          ? { evidence: `torch ${runtimeProbe?.torch.version ?? ''} / CUDA ${runtimeProbe?.torch.cudaVersion ?? ''}` }
          : usable && gpuOk
            ? {
                reason: probed
                  ? 'GPU 可见；该运行时默认解释器无 CUDA 版 torch，请在训练环境内安装或接入已有环境'
                  : unknown,
              }
            : usable
              ? { reason: probed ? '发行版内未检测到可用 GPU' : unknown }
              : notUsable),
      },
      {
        id: 'bitsandbytes_4bit',
        ...bnb4bitCapability({
          usable,
          ...(this.detail ? { notUsableReason: this.detail } : {}),
          probed,
          packages: runtimeProbe?.packages ?? null,
          cudaAvailable: runtimeProbe?.torch.cudaAvailable ?? null,
        }),
      },
      {
        id: 'flash_attn',
        level: usable ? 'conditional' : 'no',
        ...(usable ? { reason: '需本地编译，耗时且对 CUDA toolkit 版本敏感' } : notUsable),
      },
      {
        id: 'llama_factory',
        level: usable && engineOk ? 'yes' : usable ? 'conditional' : 'no',
        ...(usable && engineOk
          ? { evidence: engine?.version ?? '' }
          : usable
            ? { reason: probed ? '引擎未安装：需在训练环境内安装 llamafactory' : unknown }
            : notUsable),
      },
      {
        id: 'long_paths',
        level: usable ? 'yes' : 'no',
        ...(usable ? { reason: 'Linux 路径无 260 字符限制' } : notUsable),
      },
      {
        id: 'path_mapping',
        level: 'yes',
        reason: '/mnt/<盘> ↔ <盘>:\\ 双向映射；发行版内路径（如 ~）无宿主等价路径',
      },
      {
        id: 'gpu_monitor',
        level: usable && gpuOk ? 'yes' : 'no',
        ...(usable && gpuOk
          ? { evidence: 'nvidia-smi 可用' }
          : { reason: usable ? 'nvidia-smi 不可用' : '运行时不可用，无法监控其训练' }),
      },
    ];

    return buildMatrix(this.id, entries);
  }

  toDTO(matrix: CapabilityMatrix | null): RuntimeDTO {
    return {
      id: this.id,
      kind: this.kind,
      distro: this.distroInfo.name,
      label: this.label,
      available: this.available,
      ...(this.detail ? { detail: this.detail } : {}),
      capabilityMatrix: matrix,
    };
  }
}

function matchVersion(text: string): string | null {
  const m = text.match(/(\d+\.\d+\.\d+[\w.\-+]*)/);
  return m?.[1] ?? null;
}

function safeJson<T>(text: string): T | null {
  const line = text.trim().split(/\r?\n/).pop() ?? '';
  try {
    return JSON.parse(line) as T;
  } catch {
    return null;
  }
}
