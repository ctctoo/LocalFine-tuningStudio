<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { ArrowRight, ListChecks, ShieldAlert, Terminal, Zap } from 'lucide-vue-next';
import Panel from '@/components/Panel.vue';
import StatusPill from '@/components/StatusPill.vue';
import MetricTile from '@/components/MetricTile.vue';
import EmptyState from '@/components/EmptyState.vue';
import { useSystemStore } from '@/stores/system';
import { useEnvironmentStore } from '@/stores/environments';
import { PROBE_STATUS_META, TASK_STATE_META, formatBytes, formatDuration, relativeTime, runningTasks } from '@/utils/format';
import type { ProbeItem, RuntimeDTO } from '@ft/protocol';

const system = useSystemStore();
const envs = useEnvironmentStore();
const router = useRouter();

onMounted(async () => {
  if (!system.report) await system.loadReport();
  if (envs.items.length === 0) await envs.load();
  await system.loadTasks();
  await system.loadWorkerStatus();
});

const health = computed<{ key: string; label: string; item: ProbeItem<unknown> }[]>(() => {
  const r = system.report;
  if (!r) return [];
  return [
    { key: 'os', label: '操作系统', item: r.os as ProbeItem<unknown> },
    { key: 'gpu', label: 'NVIDIA GPU', item: r.gpu as ProbeItem<unknown> },
    { key: 'python', label: 'Python 解释器', item: r.pythons as ProbeItem<unknown> },
    { key: 'uv', label: 'uv 包管理器', item: r.uv as ProbeItem<unknown> },
    { key: 'cuda', label: 'CUDA 运行时', item: r.cuda as ProbeItem<unknown> },
    { key: 'wsl', label: 'WSL 2', item: r.wsl.available as ProbeItem<unknown> },
    { key: 'disk', label: '磁盘空间', item: r.disks as ProbeItem<unknown> },
  ];
});

const gpu = computed(() => system.gpu);
const memPct = computed(() => (gpu.value ? Math.round((gpu.value.memoryUsedMiB / gpu.value.memoryTotalMiB) * 100) : 0));
const systemDisk = computed(() => {
  const disks = system.report?.disks.value ?? [];
  const c = disks.find((d) => d.mount.startsWith('C:'));
  return c ?? disks[0] ?? null;
});
const activeTasks = computed(() => runningTasks(system.tasks));
function capCount(rt: RuntimeDTO, level: 'yes' | 'conditional' | 'no'): number {
  return (rt.capabilityMatrix?.capabilities ?? []).filter((c) => c.level === level).length;
}

const healthScore = computed(() => {
  const items = health.value;
  if (items.length === 0) return { ok: 0, total: 0 };
  return { ok: items.filter((i) => i.item.status === 'installed').length, total: items.length };
});
</script>

<template>
  <div class="mx-auto w-full max-w-[1180px] px-5 py-4">
    <div v-if="!system.report" class="ft-panel mt-6 p-0">
      <EmptyState
        title="正在读取环境状态"
        description="Core 正在真实执行系统探测（nvidia-smi、Python 枚举、磁盘状态、WSL）。完成后此页将自动更新。"
      />
    </div>

    <template v-else>
      <!-- 指标条 -->
      <div class="ft-panel mb-3 grid grid-cols-2 divide-x divide-line md:grid-cols-5">
        <MetricTile
          label="GPU"
          :value="gpu ? gpu.name.replace('NVIDIA GeForce ', '') : '未检测到'"
          :tone="gpu ? 'default' : 'bad'"
          :hint="gpu ? `驱动 ${gpu.driverVersion}` : system.report.gpu.detail"
        />
        <MetricTile
          label="显存占用"
          :value="gpu ? `${gpu.memoryUsedMiB} / ${gpu.memoryTotalMiB} MiB` : '—'"
          :hint="gpu ? `利用率 ${gpu.utilizationPct}%${gpu.temperatureC !== null ? ` · ${gpu.temperatureC}°C` : ''}` : undefined"
        />
        <MetricTile
          label="Python"
          :value="system.pythonVersions[0] ?? '未发现'"
          :tone="system.pythonVersions.length ? 'default' : 'bad'"
          :hint="`${system.pythonVersions.length} 个解释器 · ${system.report.uv.status === 'installed' ? 'uv ' + system.report.uv.version : 'uv 未安装'}`"
        />
        <MetricTile
          label="CUDA"
          :value="system.report.cuda.value?.cudaRuntimeVersion ?? '—'"
          :hint="system.report.cuda.value?.torchVersion ? `torch ${system.report.cuda.value.torchVersion}` : '未检测到 torch'"
        />
        <MetricTile
          label="磁盘剩余"
          :value="systemDisk ? formatBytes(systemDisk.freeBytes) : '—'"
          :tone="systemDisk && systemDisk.freeBytes < 20 * 1024 ** 3 ? 'warn' : 'default'"
          :hint="systemDisk ? `${systemDisk.mount} 共 ${formatBytes(systemDisk.totalBytes)}` : undefined"
          mono
        />
      </div>

      <div class="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <!-- 左：健康 + 环境 -->
        <div class="flex flex-col gap-3 lg:col-span-2">
          <Panel title="环境健康" :subtitle="`${healthScore.ok}/${healthScore.total} 项检测通过 · 探测耗时 ${formatDuration(system.report.durationMs)}`">
            <template #actions>
              <button class="ft-btn ft-btn-ghost text-2xs" @click="router.push('/environments')">
                环境管理 <ArrowRight :size="12" />
              </button>
            </template>
            <ul class="divide-y divide-line/70">
              <li v-for="h in health" :key="h.key" class="flex items-start justify-between gap-3 py-2 first:pt-0 last:pb-0">
                <div class="min-w-0">
                  <div class="flex items-center gap-2">
                    <span class="text-xs font-medium text-ink">{{ h.label }}</span>
                    <StatusPill
                      :label="PROBE_STATUS_META[h.item.status].label"
                      :tone="PROBE_STATUS_META[h.item.status].tone"
                      :detail="h.item.detail"
                    />
                  </div>
                  <p class="mt-1 line-clamp-2 text-2xs leading-relaxed text-muted">
                    {{ h.item.detail || h.item.version || '—' }}
                  </p>
                  <p v-if="h.item.warnings?.length" class="mt-1 text-2xs leading-relaxed text-warn">
                    {{ h.item.warnings.join('；') }}
                  </p>
                </div>
                <span class="shrink-0 font-mono text-[10px] text-muted/80">
                  {{ h.item.evidence?.exitCode === null ? 'no-cmd' : `exit ${h.item.evidence?.exitCode ?? '?'}` }}
                </span>
              </li>
            </ul>
          </Panel>

          <Panel title="运行环境" subtitle="Windows 原生与 WSL 各自独立实现能力判定">
            <div class="grid gap-2 sm:grid-cols-2">
              <div
                v-for="rt in system.runtimes"
                :key="rt.id"
                class="rounded-md border p-2.5"
                :class="rt.available ? 'border-line bg-surface' : 'border-line/60 bg-surface/40'"
              >
                <div class="flex items-center justify-between gap-2">
                  <div class="flex items-center gap-1.5">
                    <span class="status-dot" :class="rt.available ? 'bg-ok' : 'bg-muted'" />
                    <span class="text-xs font-medium text-ink">{{ rt.label }}</span>
                  </div>
                  <span class="text-2xs text-muted">{{ rt.available ? '可用' : '不可用' }}</span>
                </div>
                <p v-if="rt.detail" class="mt-1 text-2xs leading-relaxed text-warn">{{ rt.detail }}</p>
                <div class="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px]">
                  <span class="flex items-center gap-1 text-ok">
                    <span class="status-dot bg-ok" />{{ capCount(rt, 'yes') }} 支持
                  </span>
                  <span class="flex items-center gap-1 text-warn">
                    <span class="status-dot bg-warn" />{{ capCount(rt, 'conditional') }} 有条件
                  </span>
                  <span class="flex items-center gap-1 text-muted">
                    <span class="status-dot bg-muted/60" />{{ capCount(rt, 'no') }} 不支持
                  </span>
                </div>
              </div>
            </div>
          </Panel>
        </div>

        <!-- 右：GPU 详情 + 任务 -->
        <div class="flex flex-col gap-3">
          <Panel title="GPU" subtitle="数据源：nvidia-smi（4s 缓存）">
            <div v-if="gpu" class="space-y-3">
              <div>
                <div class="mb-1 flex items-center justify-between text-2xs text-muted">
                  <span>显存</span>
                  <span class="font-mono">{{ memPct }}%</span>
                </div>
                <div class="h-1.5 overflow-hidden rounded-full bg-surface">
                  <div
                    class="h-full rounded-full"
                    :class="memPct > 88 ? 'bg-bad' : memPct > 70 ? 'bg-warn' : 'bg-accent'"
                    :style="{ width: `${Math.max(2, memPct)}%` }"
                  />
                </div>
                <div class="mt-1 flex justify-between font-mono text-[10px] text-muted">
                  <span>{{ gpu.memoryUsedMiB }} MiB 已用</span>
                  <span>{{ gpu.memoryTotalMiB }} MiB 总量</span>
                </div>
              </div>
              <div class="grid grid-cols-2 gap-2 text-2xs">
                <div class="rounded border border-line bg-surface px-2 py-1.5">
                  <div class="ft-label">利用率</div>
                  <div class="mt-0.5 font-mono text-ink">{{ gpu.utilizationPct }}%</div>
                </div>
                <div class="rounded border border-line bg-surface px-2 py-1.5">
                  <div class="ft-label">温度</div>
                  <div class="mt-0.5 font-mono text-ink">{{ gpu.temperatureC ?? '—' }}{{ gpu.temperatureC !== null ? ' °C' : '' }}</div>
                </div>
              </div>
              <p class="text-2xs leading-relaxed text-muted">
                单卡 8GB 级别，7B 模型 QLoRA 处于临界区间；预检查会给出风险等级而非直接放行。
              </p>
            </div>
            <EmptyState v-else title="未检测到可用 GPU" :description="system.report.gpu.detail ?? 'nvidia-smi 不可用'" />
          </Panel>

          <Panel title="最近任务" :subtitle="activeTasks.length ? `${activeTasks.length} 个运行中` : '暂无运行中任务'">
            <template #actions>
              <button class="ft-btn ft-btn-ghost text-2xs" @click="router.push('/tasks')">
                全部 <ArrowRight :size="12" />
              </button>
            </template>
            <ul v-if="system.tasks.length" class="divide-y divide-line/70">
              <li v-for="t in system.tasks.slice(0, 5)" :key="t.id" class="py-1.5 first:pt-0 last:pb-0">
                <div class="flex items-center justify-between gap-2">
                  <span class="truncate font-mono text-[11px] text-ink">{{ t.id }}</span>
                  <StatusPill
                    :label="TASK_STATE_META[t.state]?.label ?? t.state"
                    :tone="TASK_STATE_META[t.state]?.tone ?? 'neutral'"
                  />
                </div>
                <div class="mt-0.5 text-[10px] text-muted">
                  step {{ t.currentStep }}<span v-if="t.totalSteps"> / {{ t.totalSteps }}</span> ·
                  {{ relativeTime(t.startedAt) }}
                </div>
              </li>
            </ul>
            <EmptyState
              v-else
              title="还没有训练任务"
              description="Phase 3 将接入 LLaMA-Factory 引擎。当前版本已完成环境与 Worker 链路，任务执行尚未开放。"
            >
              <template #icon>
                <ListChecks :size="15" />
              </template>
            </EmptyState>
          </Panel>
        </div>
      </div>

      <!-- 警告 -->
      <Panel v-if="system.warnings.length" class="mt-3" title="需要注意">
        <ul class="space-y-1.5">
          <li v-for="(w, i) in system.warnings" :key="i" class="flex items-start gap-2 text-2xs leading-relaxed text-warn">
            <ShieldAlert :size="12" class="mt-[2px] shrink-0" />
            <span>{{ w }}</span>
          </li>
        </ul>
      </Panel>

      <!-- 依赖与重依赖提示 -->
      <Panel class="mt-3" title="训练依赖快照" :subtitle="`系统级解释器内的包版本（${system.report.generatedAt}）`">
        <div class="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
          <div
            v-for="dep in system.report.deps"
            :key="dep.name"
            class="flex items-center justify-between rounded border border-line bg-surface px-2 py-1.5"
          >
            <span class="flex items-center gap-1.5 text-2xs text-ink">
              <Zap v-if="dep.ok" :size="11" class="text-ok" />
              <Terminal v-else :size="11" class="text-muted" />
              {{ dep.name }}
            </span>
            <span class="font-mono text-[10px]" :class="dep.ok ? 'text-ok' : 'text-muted'">
              {{ dep.installedVersion ?? '未安装' }}
            </span>
          </div>
        </div>
        <p class="mt-2 text-[10px] leading-relaxed text-muted">
          这些包安装在系统解释器中；训练时建议为项目单独创建环境，避免版本互相破坏。
        </p>
      </Panel>
    </template>
  </div>
</template>
