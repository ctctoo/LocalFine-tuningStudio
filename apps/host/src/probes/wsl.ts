import type { ProbeItem, WslDistro, WslProbe } from '@ft/protocol';
import { execFile, tail } from '../util/exec.js';
import { evidenceOf } from '../util/ps.js';

export interface WslList {
  distros: WslDistro[];
  raw: string;
}

/**
 * `wsl.exe -l -v` 解析。
 * 输出为 UTF-16LE（decodeCliBuffer 已处理），首行为表头，行格式：
 *   `* Ubuntu-22.04    Running         2`
 */
export function parseWslList(stdout: string): WslDistro[] {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const out: WslDistro[] = [];
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (/^(windows subsystem|适用于 linux|没有已安装|no installed)/i.test(trimmed)) continue;
    const isDefault = trimmed.startsWith('*');
    const body = (isDefault ? trimmed.slice(1) : trimmed).trim();
    // distro 名可能含空格，从右往左取最后两个 token 为 STATE 与 VERSION
    const parts = body.split(/\s{2,}|\t+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length < 3) continue;
    const version = parts[parts.length - 1];
    const state = parts[parts.length - 2];
    const name = parts.slice(0, parts.length - 2).join(' ');
    if (!name || !/^\d$/.test(version ?? '')) continue;
    out.push({
      name,
      isDefault,
      version: version === '1' ? 1 : version === '2' ? 2 : null,
      state: state ?? 'Unknown',
    });
  }
  return out;
}

export async function probeWsl(): Promise<WslProbe> {
  const started = Date.now();
  const r = await execFile('wsl.exe', ['-l', '-v'], { timeoutMs: 20_000 });

  if (r.spawnError === 'ENOENT') {
    return {
      available: {
        status: 'not_installed',
        detail: '未找到 wsl.exe（WSL 未安装）',
        evidence: evidenceOf(r),
      },
    };
  }
  if (r.spawnError && r.spawnError !== 'ENOENT') {
    return {
      available: {
        status: 'inaccessible',
        detail: `无法执行 wsl.exe（${r.spawnError}）：可能被安全策略或权限限制阻止`,
        evidence: evidenceOf(r),
      },
    };
  }
  if (r.timedOut) {
    return {
      available: { status: 'probe_failed', detail: 'wsl.exe 调用超时（可能正在初始化 WSL）', evidence: evidenceOf(r) },
    };
  }
  // 未安装任何发行版时 wsl 返回非零并给出提示
  if (r.exitCode !== 0) {
    const msg = `${r.stdout}\n${r.stderr}`;
    if (/no installed distributions|没有已安装的分发|WSL_E_DEFAULT_DISTRO/i.test(msg)) {
      return {
        available: {
          status: 'not_installed',
          detail: 'WSL 已启用但未安装任何 Linux 发行版',
          evidence: evidenceOf(r),
        },
      };
    }
    return {
      available: {
        status: 'probe_failed',
        detail: `wsl.exe 执行失败（exit=${r.exitCode}）: ${tail(msg, 300) || '无输出'}`,
        evidence: evidenceOf(r),
      },
    };
  }

  const distros = parseWslList(r.stdout);
  if (distros.length === 0) {
    return {
      available: {
        status: 'not_installed',
        detail: 'WSL 命令可用但未解析到任何发行版',
        evidence: evidenceOf(r),
      },
    };
  }
  const warnings: string[] = [];
  if (distros.every((d) => d.version === 1)) {
    warnings.push('所有发行版均为 WSL 1，训练性能与 GPU 透传不可用');
  }
  return {
    available: {
      status: 'installed',
      value: { distros },
      version: `${distros.length} distro(s)`,
      detail: `默认发行版: ${distros.find((d) => d.isDefault)?.name ?? '未设置'}`,
      evidence: { ...evidenceOf(r), durationMs: Date.now() - started },
      ...(warnings.length ? { warnings } : {}),
    },
  };
}

/** 运行时可用性判断结果（供 Provider 使用）。 */
export function wslUsable(item: ProbeItem<unknown>): boolean {
  return item.status === 'installed';
}
