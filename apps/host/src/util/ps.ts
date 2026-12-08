import type { ProbeEvidence } from '@ft/protocol';
import { execFile, tail, type ExecResult } from './exec.js';

/** PowerShell 调用封装。
 * 传入的 script 必须是模块内常量（不含任何用户输入），因此不存在拼接注入面。
 * 强制 UTF-8 输出，避免中文 Windows 代码页乱码。
 */
export async function powershell(script: string, timeoutMs = 20_000): Promise<ExecResult> {
  const preamble =
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;' +
    '$ProgressPreference="SilentlyContinue";';
  return execFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', preamble + script],
    { timeoutMs },
  );
}

export async function powershellJson<T>(script: string, timeoutMs = 20_000): Promise<{ result: ExecResult; data: T | null }> {
  const wrapped = `$ErrorActionPreference='Stop';try{ ${script} | ConvertTo-Json -Compress -Depth 6 }catch{ Write-Error $_ }`;
  const result = await powershell(wrapped, timeoutMs);
  if (result.exitCode !== 0 || !result.stdout.trim()) return { result, data: null };
  try {
    return { result, data: JSON.parse(result.stdout) as T };
  } catch {
    return { result, data: null };
  }
}

export function evidenceOf(r: ExecResult, args?: string[]): ProbeEvidence {
  return {
    command: r.command,
    ...(args ? { args } : { args: r.args }),
    exitCode: r.exitCode,
    durationMs: r.durationMs,
    ...(r.stdout.trim() ? { stdoutTail: tail(r.stdout, 400) } : {}),
    ...(r.stderr.trim() ? { stderrTail: tail(r.stderr, 400) } : {}),
  };
}

/** spawn 失败（ENOENT）→ 未安装；有退出码但非 0 → 探测失败。 */
export function classify(r: ExecResult): 'installed' | 'not_installed' | 'probe_failed' | 'inaccessible' {
  if (r.spawnError === 'ENOENT') return 'not_installed';
  if (r.spawnError) return 'inaccessible';
  if (r.timedOut) return 'probe_failed';
  if (r.exitCode === 0) return 'installed';
  return 'probe_failed';
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length) as R[];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T, i);
    }
  });
  await Promise.all(workers);
  return out;
}
