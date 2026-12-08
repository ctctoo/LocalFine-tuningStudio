import fs from 'node:fs';
import path from 'node:path';
import { FtError } from '@ft/protocol';

/**
 * 导入路径解析。
 *
 * 设计原则：
 * 1. **不猜**——相对路径直接拒绝（否则会解析到 Core 的工作目录，导入错误的模型）。
 * 2. **不静默兜底**——目录里有多个模型时列出候选，而不是随便挑一个。
 * 3. **唯一候选可自动采用**——只找到一个模型就明确告知"已进入 xxx"，可回溯。
 */

export type ImportPathKind = 'posix' | 'win' | 'unc-wsl';

export interface NormalizedImportPath {
  kind: ImportPathKind;
  /** 归一化后的路径：posix/unc-wsl 为 Linux 路径，win 为 Windows 路径 */
  value: string;
  distro: string | null;
  /** 用户原始输入（已去空白与引号），用于错误提示 */
  display: string;
}

export interface ModelCandidate {
  /** runtime 视角路径（Linux 为 /...，Windows 为 D:\...） */
  runtimePath: string;
  fsPath: string;
  name: string;
  architecture: string | null;
  hasWeights: boolean;
  hasTokenizer: boolean;
  isAdapter: boolean;
  fileCount: number;
}

export interface ResolveTargetResult {
  /** 命中的模型目录（唯一时） */
  target: { fsDir: string; runtimePath: string; descended: string[] } | null;
  /** 目录树中发现的候选（多个时不自动选择） */
  candidates: ModelCandidate[];
  /** 深度内一个模型都没找到时为 true，用于生成"目录里有什么"的提示 */
  empty: boolean;
  /** 未命中时给用户看的目录概况（前若干个条目） */
  sampleEntries: string[];
}

const MAX_DEPTH = 3;
const MAX_CANDIDATES = 20;

function isWinPath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p);
}

function stripTrailingSep(p: string, win: boolean): string {
  if (win) {
    const trimmed = p.replace(/[\\/]+$/, '');
    // 保留根盘符 "D:\"
    return /^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
  }
  if (p === '/') return '/';
  return p.replace(/\/+$/, '') || '/';
}

/**
 * 归一化用户输入的路径。只做确定性变换，不做"猜测式修正"。
 * `~` 由调用方先按运行时 $HOME 展开（需要异步执行命令），这里不处理。
 */
export function normalizeImportPath(raw: string): NormalizedImportPath {
  const display = raw.trim().replace(/^["']+|["']+$/g, '');
  if (!display) throw new FtError('FT_E4001', '路径为空');

  // Windows 长路径前缀 \\?\C:\... 对 Node 无意义，去掉
  let p = display.replace(/^\\\\\?\\/, '');

  // \\wsl.localhost\Ubuntu\home\chan\... 或 \\wsl$\Ubuntu\...
  const unc = p.match(/^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(?:\\(.*))?$/i);
  if (unc && unc[1]) {
    const distro = unc[1];
    const rest = (unc[2] ?? '').replace(/\\/g, '/');
    const linux = stripTrailingSep(`/${rest.replace(/^\/+/, '')}`, false);
    return { kind: 'unc-wsl', value: linux, distro, display };
  }

  if (isWinPath(p)) {
    const win = stripTrailingSep(p.replace(/\//g, '\\'), true);
    return { kind: 'win', value: win, distro: null, display };
  }

  if (p.startsWith('/')) {
    return { kind: 'posix', value: stripTrailingSep(p, false), distro: null, display };
  }

  throw new FtError(
    'FT_E4001',
    `请填写绝对路径：${display}`,
    '相对路径会以 Core 的工作目录为基准，容易导入到错误的模型；Windows 用 D:\\models\\x，WSL 用 /home/<user>/models/x',
  );
}

/** Windows 盘符统一大写，避免同一路径产生两条记录（SQLite 比较区分大小写）。 */
export function canonicalPath(p: string): string {
  if (isWinPath(p)) {
    const drive = p.slice(0, 1).toUpperCase();
    return drive + p.slice(1).replace(/[\\/]+$/, '');
  }
  return stripTrailingSep(p, false);
}

function joinFs(base: string, seg: string): string {
  return base.includes('\\') ? path.win32.join(base, seg) : path.posix.join(base, seg);
}

function joinRuntime(base: string, seg: string): string {
  return base.includes('\\') ? path.win32.join(base, seg) : path.posix.join(base, seg);
}

function listDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.'))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

function listNames(dir: string): Set<string> | null {
  try {
    return new Set(fs.readdirSync(dir));
  } catch {
    return null;
  }
}

function isModelDir(names: Set<string>): boolean {
  return names.has('config.json') || names.has('adapter_config.json');
}

/** snapshots 下优先 master/main，否则取最新修改的修订目录。 */
function pickSnapshotRev(snapshotsDir: string): string | null {
  const revs = listDirs(snapshotsDir);
  if (revs.length === 0) return null;
  const preferred = revs.find((r) => r === 'master' || r === 'main');
  if (preferred) return preferred;
  let best: string | null = null;
  let bestTime = -1;
  for (const rev of revs) {
    try {
      const t = fs.statSync(path.join(snapshotsDir, rev)).mtimeMs;
      if (t > bestTime) {
        bestTime = t;
        best = rev;
      }
    } catch {
      // 忽略不可读项
    }
  }
  return best ?? revs[0] ?? null;
}

function readArchitecture(fsDir: string): string | null {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(fsDir, 'config.json'), 'utf8')) as {
      architectures?: unknown;
    };
    const arch = Array.isArray(cfg.architectures) ? cfg.architectures[0] : null;
    return typeof arch === 'string' ? arch : null;
  } catch {
    return null;
  }
}

/**
 * 从用户给的目录出发，定位模型。
 * - 目录本身就是模型 → 直接命中
 * - 只有唯一候选 → 自动进入，并记录 descended 供上层提示
 * - 多个候选 → 不选，返回列表由调用方报错/展示
 */
export function resolveImportTarget(fsDir: string, runtimePath: string): ResolveTargetResult {
  if (!fs.existsSync(fsDir)) throw new FtError('FT_E4001', `目录不存在: ${fsDir}`, runtimePath);

  const rootNames = listNames(fsDir);
  if (!rootNames) {
    throw new FtError('FT_E4001', `目录无法读取（权限或 9p 映射问题）: ${fsDir}`, runtimePath);
  }
  if (rootNames.has('config.json') || rootNames.has('adapter_config.json')) {
    return { target: { fsDir, runtimePath, descended: [] }, candidates: [], empty: false, sampleEntries: [] };
  }

  const candidates: ModelCandidate[] = [];
  let sawAnyEntry = rootNames.size > 0;

  // 广度优先：优先沿 snapshots / hub 下潜，其余按深度展开
  const queue: { fsDir: string; runtimePath: string; depth: number; trail: string[] }[] = [
    { fsDir, runtimePath, depth: 0, trail: [] },
  ];
  const visited = new Set<string>([fsDir]);

  while (queue.length > 0 && candidates.length < MAX_CANDIDATES) {
    const node = queue.shift();
    if (!node) break;
    const names = listNames(node.fsDir);
    if (!names) continue;

    if (node.depth > 0 && isModelDir(names)) {
      const tokenizerFiles = ['tokenizer.json', 'tokenizer.model', 'vocab.json', 'sentencepiece.bpe.model'];
      candidates.push({
        runtimePath: node.runtimePath,
        fsPath: node.fsDir,
        name: suggestName(node.runtimePath),
        architecture: readArchitecture(node.fsDir),
        hasWeights:
          names.has('adapter_model.safetensors') ||
          names.has('model.safetensors') ||
          [...names].some((n) => n.endsWith('.safetensors') || n.endsWith('.bin') || n.endsWith('.gguf')),
        hasTokenizer: tokenizerFiles.some((f) => names.has(f)),
        isAdapter: names.has('adapter_config.json'),
        fileCount: names.size,
      });
      continue;
    }
    if (node.depth >= MAX_DEPTH) continue;

    const children = listDirs(node.fsDir);
    if (children.length > 0) sawAnyEntry = true;

    // 优先单路径下潜，避免在大仓库里展开成几十个候选
    const ordered: string[] = [];
    if (children.includes('snapshots')) {
      const rev = pickSnapshotRev(joinFs(node.fsDir, 'snapshots'));
      if (rev) ordered.push(path.posix.join('snapshots', rev));
    }
    if (children.includes('hub')) ordered.push('hub');
    for (const child of children) {
      if (child === 'snapshots' || child === 'hub') continue;
      ordered.push(child);
    }

    for (const child of ordered) {
      const nextFs = joinFs(node.fsDir, child);
      if (visited.has(nextFs)) continue;
      visited.add(nextFs);
      queue.push({
        fsDir: nextFs,
        runtimePath: joinRuntime(node.runtimePath, child),
        depth: node.depth + 1,
        trail: [...node.trail, child],
      });
    }
  }

  if (candidates.length === 1) {
    const only = candidates[0];
    if (!only) return { target: null, candidates: [], empty: !sawAnyEntry, sampleEntries: [] };
    const rel = only.runtimePath.slice(runtimePath.length).replace(/^[/\\]+/, '');
    return {
      target: {
        fsDir: only.fsPath,
        runtimePath: only.runtimePath,
        descended: rel ? rel.split(/[/\\]+/).filter(Boolean) : [],
      },
      candidates: [only],
      empty: false,
      sampleEntries: [],
    };
  }

  const sampleEntries = [...rootNames].filter((n) => !n.startsWith('.')).slice(0, 8);
  return { target: null, candidates, empty: !sawAnyEntry, sampleEntries };
}

/**
 * 从模型目录路径推一个好读的名字。
 * ModelScope/HF 缓存里真实目录常是 `snapshots/master`，直接用 basename 会得到 "master"。
 */
export function suggestName(runtimePath: string): string {
  const segs = runtimePath.split(/[/\\]+/).filter(Boolean);
  let name = segs[segs.length - 1] ?? runtimePath;
  const parent = segs[segs.length - 2];
  const isRev = name === 'master' || name === 'main' || /^[0-9a-f]{7,40}$/.test(name);
  if (isRev && parent === 'snapshots') {
    name = segs[segs.length - 3] ?? name;
  } else if (isRev && segs.length >= 2) {
    name = parent ?? name;
  }
  // HF: models--org--name → org/name
  if (name.startsWith('models--')) return name.slice('models--'.length).replace(/--/g, '/');
  return name;
}

/** 把候选列表转成可直接展示的多行文本。 */
export function formatCandidates(candidates: ModelCandidate[], displayPath: string, limit = 8): string {
  const shown = candidates.slice(0, limit);
  const lines = shown.map((c) => {
    const tags = [c.architecture ?? '未知架构', c.isAdapter ? 'adapter' : '完整模型'];
    if (!c.hasTokenizer) tags.push('无 tokenizer');
    return `· ${c.runtimePath}  (${tags.join(' · ')})`;
  });
  if (candidates.length > shown.length) lines.push(`· …另有 ${candidates.length - shown.length} 个`);
  return `${displayPath} 下有 ${candidates.length} 个模型，请指定其中一个：\n${lines.join('\n')}`;
}
