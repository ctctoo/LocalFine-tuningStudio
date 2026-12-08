import type { ProbeReport, ProbeStatus, RuntimeDTO, TaskDTO } from '@ft/protocol';

export function formatBytes(bytes: number | null | undefined, digits = 1): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : digits)} ${units[i]}`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const min = Math.floor(ms / 60_000);
  const sec = Math.round((ms % 60_000) / 1000);
  return `${min} min ${sec}s`;
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return iso;
  const diff = Date.now() - t;
  if (diff < 5_000) return '刚刚';
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

export interface StatusMeta {
  label: string;
  tone: 'ok' | 'warn' | 'bad' | 'neutral' | 'info';
}

export const PROBE_STATUS_META: Record<ProbeStatus, StatusMeta> = {
  installed: { label: '可用', tone: 'ok' },
  not_installed: { label: '未安装', tone: 'bad' },
  incompatible: { label: '版本不兼容', tone: 'warn' },
  probe_failed: { label: '检测失败', tone: 'bad' },
  inaccessible: { label: '不可访问', tone: 'warn' },
  installing: { label: '安装中', tone: 'info' },
};

export const TASK_STATE_META: Record<string, StatusMeta> = {
  CREATED: { label: '已创建', tone: 'neutral' },
  VALIDATING: { label: '校验中', tone: 'info' },
  QUEUED: { label: '排队中', tone: 'info' },
  RUNNING: { label: '运行中', tone: 'ok' },
  CHECKPOINTING: { label: '保存检查点', tone: 'info' },
  COMPLETED: { label: '已完成', tone: 'ok' },
  FAILED: { label: '失败', tone: 'bad' },
  CANCELLED: { label: '已取消', tone: 'neutral' },
  INTERRUPTED: { label: '已中断', tone: 'warn' },
};

export function gpuSummary(report: ProbeReport | null): { used: number; total: number; name: string; util: number } | null {
  const gpu = report?.gpu.value?.[0];
  if (!gpu) return null;
  return { used: gpu.memoryUsedMiB, total: gpu.memoryTotalMiB, name: gpu.name, util: gpu.utilizationPct };
}

export function runningTasks(tasks: TaskDTO[]): TaskDTO[] {
  return tasks.filter((t) => t.state === 'RUNNING' || t.state === 'CHECKPOINTING');
}

export function defaultRuntime(runtimes: RuntimeDTO[]): RuntimeDTO | null {
  return runtimes.find((r) => r.available && r.kind === 'windows-native') ?? runtimes.find((r) => r.available) ?? null;
}

/** 参数量显示：7.5B / 380M */
export function formatParams(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count)) return '—';
  if (count >= 1e12) return `${(count / 1e12).toFixed(2)}T`;
  if (count >= 1e9) return `${(count / 1e9).toFixed(2)}B`;
  if (count >= 1e6) return `${(count / 1e6).toFixed(0)}M`;
  if (count >= 1e3) return `${(count / 1e3).toFixed(0)}K`;
  return `${count}`;
}

export function formatCount(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  return n.toLocaleString('zh-CN');
}

export const MODEL_KIND_META: Record<string, StatusMeta> = {
  base: { label: '基础模型', tone: 'info' },
  lora_adapter: { label: 'LoRA Adapter', tone: 'ok' },
  merged: { label: '合并模型', tone: 'ok' },
  quantized: { label: '量化模型', tone: 'warn' },
  unverified: { label: '待验证', tone: 'neutral' },
};

export const SCHEMA_LABEL: Record<string, string> = {
  alpaca: 'Alpaca',
  sharegpt: 'ShareGPT',
  messages: 'OpenAI Messages',
  custom: '自定义',
};
