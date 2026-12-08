import fs from 'node:fs';
import { statfs } from 'node:fs/promises';
import type { DiskInfo, ProbeItem } from '@ft/protocol';

const LETTERS = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

/** 磁盘探测用 fs.statfs，不调用外部命令（避免高开销与编码问题）。 */
export async function probeDisks(): Promise<ProbeItem<DiskInfo[]>> {
  const started = Date.now();
  if (process.platform !== 'win32') {
    try {
      const s = await statfs('/');
      return {
        status: 'installed',
        value: [{ mount: '/', label: '/', totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize }],
        evidence: { command: 'fs.statfs', exitCode: 0, durationMs: Date.now() - started },
      };
    } catch (e) {
      return { status: 'probe_failed', detail: (e as Error).message };
    }
  }

  const disks: DiskInfo[] = [];
  for (const letter of LETTERS) {
    const mount = `${letter}:\\`;
    if (!fs.existsSync(mount)) continue;
    try {
      const s = await statfs(mount);
      disks.push({
        mount,
        label: letter,
        totalBytes: Number(s.blocks) * Number(s.bsize),
        freeBytes: Number(s.bavail) * Number(s.bsize),
      });
    } catch {
      // 某些驱动器（如只读/未就绪的网络盘）会失败，跳过而不中断
    }
  }

  if (disks.length === 0) {
    return { status: 'probe_failed', detail: '未能读取任何磁盘卷信息', evidence: { command: 'fs.statfs', exitCode: null, durationMs: Date.now() - started } };
  }

  const warnings: string[] = [];
  const small = disks.filter((d) => d.freeBytes < 20 * 1024 ** 3);
  if (small.length === disks.length) {
    warnings.push('所有卷剩余空间均 < 20 GB，模型与检查点可能写入失败');
  }

  const sorted = disks.sort((a, b) => a.mount.localeCompare(b.mount));
  return {
    status: 'installed',
    value: sorted,
    detail: sorted.map((d) => `${d.mount} ${formatGiB(d.freeBytes)} 可用 / ${formatGiB(d.totalBytes)}`).join(' · '),
    evidence: { command: 'fs.statfs', exitCode: 0, durationMs: Date.now() - started },
    ...(warnings.length ? { warnings } : {}),
  };
}

function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
