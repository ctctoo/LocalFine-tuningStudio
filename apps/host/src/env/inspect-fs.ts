import fs from 'node:fs';
import path from 'node:path';
import type { RuntimeProvider } from '../providers/types.js';

/**
 * 环境静态检查：只读文件系统，不执行任何命令。
 *
 * 为什么需要：WSL 环境里的解释器是 Linux ELF，Windows 侧无法执行；
 * 当 wsl.exe 不可调用（权限/策略）时，执行式校验会全盘失败，
 * 但版本信息其实完整地写在 pyvenv.cfg 与 site-packages 的 .dist-info 里。
 * 静态检查能给出**真实**版本，只是不能证明"能跑起来"——两者必须区分。
 */

export interface FsEnvInspection {
  method: 'filesystem';
  rootPath: string;
  fsPath: string | null;
  pythonPath: string | null;
  pythonExists: boolean;
  pythonVersion: string | null;
  manager: 'uv' | 'venv' | 'external';
  uvVersion: string | null;
  packages: Record<string, string | null>;
  torchCuda: string | null;
  hasLlamaFactory: boolean;
  hasBitsandbytes: boolean;
  sitePackages: string | null;
  warnings: string[];
}

const WANTED = ['torch', 'transformers', 'peft', 'accelerate', 'trl', 'datasets', 'bitsandbytes', 'llamafactory'];

export function inspectEnvironmentFiles(provider: RuntimeProvider, rootPath: string): FsEnvInspection {
  const warnings: string[] = [];
  const fsPath = provider.toFsPath(rootPath);
  const result: FsEnvInspection = {
    method: 'filesystem',
    rootPath,
    fsPath,
    pythonPath: null,
    pythonExists: false,
    pythonVersion: null,
    manager: 'external',
    uvVersion: null,
    packages: {},
    torchCuda: null,
    hasLlamaFactory: false,
    hasBitsandbytes: false,
    sitePackages: null,
    warnings,
  };

  if (!fsPath) {
    warnings.push('该路径无法从宿主读取（不可映射），静态检查跳过');
    return result;
  }
  if (!safeExists(fsPath)) {
    warnings.push(`环境目录不存在: ${rootPath}`);
    return result;
  }

  // pyvenv.cfg
  const cfgPath = path.join(fsPath, 'pyvenv.cfg');
  if (safeExists(cfgPath)) {
    const cfg = safeRead(cfgPath);
    if (cfg) {
      const uv = cfg.match(/^uv\s*=\s*(\S+)/m);
      if (uv?.[1]) {
        result.uvVersion = uv[1];
        result.manager = 'uv';
      } else {
        result.manager = 'venv';
      }
      const vi = cfg.match(/^version_info\s*=\s*(\S+)/m);
      if (vi?.[1]) result.pythonVersion = vi[1];
    }
  }

  // 解释器：不能直接 stat `bin/python` —— uv/venv 的它是链式符号链接，
  // 9p 在宿主侧解析不到（会得到 EISDIR），但目录列举是可靠的。
  const picked = pickPython(provider, rootPath, fsPath);
  if (picked) {
    result.pythonPath = picked.runtimePath;
    result.pythonExists = true;
    if (picked.symlinkUnreadable) {
      warnings.push('解释器是符号链接，宿主侧无法直接读取；不影响在运行时内执行');
    }
  } else {
    warnings.push('未找到 bin/python（或 Scripts/python.exe），该目录可能不是虚拟环境');
  }

  // site-packages
  const sitePackages = findSitePackages(fsPath);
  if (sitePackages) {
    result.sitePackages = sitePackages;
    const entries = safeList(sitePackages);
    for (const entry of entries) {
      const m = entry.match(/^([A-Za-z0-9_.]+)-([\d][\w.\-+]*)\.dist-info$/);
      if (!m || !m[1] || !m[2]) continue;
      const name = m[1].toLowerCase().replace(/-/g, '_');
      if (WANTED.includes(name) && !result.packages[name]) {
        result.packages[name] = m[2];
      }
      if (name === 'llama_factory') {
        result.hasLlamaFactory = true;
        result.packages['llamafactory'] = m[2];
      }
      if (name === 'bitsandbytes') result.hasBitsandbytes = true;
    }
    for (const pkg of WANTED) {
      if (!(pkg in result.packages)) result.packages[pkg] = null;
    }

    // torch 的 CUDA 编译版本写在 torch/version.py，无需 import
    const torchVersionFile = path.join(sitePackages, 'torch', 'version.py');
    if (safeExists(torchVersionFile)) {
      const text = safeRead(torchVersionFile);
      const m = text?.match(/^cuda:\s*Optional\[str\]\s*=\s*'([^']+)'/m);
      if (m?.[1]) result.torchCuda = m[1];
    }
  } else {
    warnings.push('未找到 site-packages，依赖版本无法静态读取');
  }

  if (!result.pythonVersion) {
    // 退化：从 lib/pythonX.Y 目录名推断
    const libDir = path.join(fsPath, 'lib');
    const guess = safeList(libDir).find((d) => /^python\d+\.\d+$/.test(d));
    if (guess) result.pythonVersion = guess.replace('python', '');
  }

  return result;
}

function findSitePackages(root: string): string | null {
  const direct = path.join(root, 'Lib', 'site-packages'); // Windows venv
  if (safeExists(direct)) return direct;

  const lib = path.join(root, 'lib');
  for (const entry of safeList(lib)) {
    if (!/^python\d+\.\d+$/.test(entry)) continue;
    const candidate = path.join(lib, entry, 'site-packages');
    if (safeExists(candidate)) return candidate;
  }
  return null;
}

function safeExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function safeRead(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

function safeList(p: string): string[] {
  try {
    return fs.readdirSync(p);
  } catch {
    return [];
  }
}


/**
 * 在 venv 根下定位解释器：
 * 1) POSIX: bin/ 下形如 python / python3 / python3.11 的条目（目录列举，不 stat 符号链接）
 * 2) Windows: Scripts/python.exe
 */
function pickPython(
  provider: RuntimeProvider,
  rootPath: string,
  fsPath: string,
): { runtimePath: string; symlinkUnreadable: boolean } | null {
  const binDir = path.join(fsPath, 'bin');
  if (safeExists(binDir)) {
    const names = safeList(binDir).filter((n) => /^python(\d+(\.\d+)?)?$/.test(n));
    if (names.length > 0) {
      // 优先无版本号的 python，其次最高版本
      const chosen = names.includes('python')
        ? 'python'
        : [...names].sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0]!;
      const runtimePath = path.posix.join(rootPath, 'bin', chosen);
      const fsTarget = provider.toFsPath(runtimePath);
      const symlinkUnreadable = !fsTarget || !safeExists(fsTarget);
      return { runtimePath, symlinkUnreadable };
    }
  }

  const scriptsDir = path.join(fsPath, 'Scripts');
  if (safeExists(path.join(scriptsDir, 'python.exe'))) {
    return { runtimePath: provider.venvPython(rootPath), symlinkUnreadable: false };
  }
  return null;
}
