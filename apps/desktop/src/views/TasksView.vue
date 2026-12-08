<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { ListChecks, RefreshCw, Square } from 'lucide-vue-next';
import Panel from '@/components/Panel.vue';
import EmptyState from '@/components/EmptyState.vue';
import StatusPill from '@/components/StatusPill.vue';
import { api } from '@/api/client';
import { useSystemStore } from '@/stores/system';
import { useUiStore } from '@/stores/ui';
import { TASK_STATE_META, formatTime } from '@/utils/format';

interface Metric {
  step: number;
  loss: number | null;
  eval_loss: number | null;
  lr: number | null;
  epoch: number | null;
  gpu_mem_mb: number | null;
}
interface TaskDetail {
  task: {
    id: string;
    state: string;
    currentStep: number;
    totalSteps: number;
    errorCode: string | null;
    errorMessage: string | null;
    pid: number | null;
    startedAt: string | null;
    logPath: string | null;
  };
  metrics: Metric[];
  checkpoints: { id: string; step: number; path: string; size_bytes: number | null; kind: string; resumable: number }[];
  logTail: string[];
}

const system = useSystemStore();
const ui = useUiStore();
const detail = ref<TaskDetail | null>(null);
const busy = ref(false);
let timer: number | null = null;

onMounted(async () => {
  await system.loadTasks();
  const first = system.tasks[0];
  if (first) await refresh(first.id);
  timer = window.setInterval(() => {
    const running = system.tasks.some((t) => t.state === 'RUNNING' || t.state === 'CHECKPOINTING');
    if (!running) return;
    const id = detail.value?.task.id;
    if (id) void refresh(id);
    void system.loadTasks();
  }, 3000);
});

onUnmounted(() => {
  if (timer !== null) window.clearInterval(timer);
});

async function refresh(id: string): Promise<void> {
  try {
    detail.value = await api<TaskDetail>(`/api/tasks/${id}`);
  } catch {
    detail.value = null;
  }
}

async function exportAdapter(id: string): Promise<void> {
  busy.value = true;
  try {
    const data = await api<{ exportPath: string; files: unknown[] }>(`/api/tasks/${id}/export`, { method: 'POST' });
    ui.toast('ok', `已导出 ${data.files.length} 个文件`, data.exportPath);
  } catch (e) {
    ui.toast('bad', '导出失败', (e as Error).message);
  } finally {
    busy.value = false;
  }
}

async function stopTask(id: string): Promise<void> {
  busy.value = true;
  try {
    await api(`/api/tasks/${id}/stop`, { method: 'POST', json: { mode: 'checkpoint' } });
    ui.toast('ok', '已请求停止', '从最近检查点仍可恢复');
    await refresh(id);
    await system.loadTasks();
  } catch (e) {
    ui.toast('bad', '停止失败', (e as Error).message);
  } finally {
    busy.value = false;
  }
}

const chart = computed(() => {
  const all = detail.value?.metrics ?? [];
  const train = all.filter((x) => x.loss !== null);
  const evalPoints = all.filter((x) => x.eval_loss !== null);
  if (train.length < 2 && evalPoints.length < 2) return null;
  const w = 520;
  const h = 90;
  const values = [...train.map((x) => x.loss as number), ...evalPoints.map((x) => x.eval_loss as number)];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const path = (rows: Metric[], key: 'loss' | 'eval_loss') =>
    rows
      .map((x, i) => {
        const px = rows.length > 1 ? (i / (rows.length - 1)) * w : w / 2;
        const py = h - ((x[key]! - min) / span) * (h - 8) - 4;
        return `${px.toFixed(1)},${py.toFixed(1)}`;
      })
      .join(' ');
  return { w, h, min, max, train: path(train, 'loss'), eval: path(evalPoints, 'eval_loss'), count: train.length };
});

const lastLoss = computed(() => {
  const m = detail.value?.metrics ?? [];
  for (let i = m.length - 1; i >= 0; i--) {
    const v = m[i]?.loss;
    if (typeof v === 'number') return v;
  }
  return null;
});
</script>

<template>
  <div class="mx-auto w-full max-w-[1180px] px-5 py-4">
    <div class="grid grid-cols-1 gap-3 lg:grid-cols-5">
      <Panel class="lg:col-span-2" title="训练任务" :subtitle="`${system.tasks.length} 条 · 状态由 Core 管理`" dense>
        <template #actions>
          <button class="ft-btn ft-btn-ghost h-[24px] w-[24px] p-0" title="刷新" @click="system.loadTasks()">
            <RefreshCw :size="11" />
          </button>
        </template>
        <div v-if="system.tasks.length" class="max-h-[560px] overflow-y-auto">
          <button
            v-for="t in system.tasks"
            :key="t.id"
            class="block w-full border-b border-line/60 px-3 py-2 text-left last:border-0 hover:bg-surface"
            :class="detail?.task.id === t.id ? 'bg-surface' : ''"
            @click="refresh(t.id)"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="truncate font-mono text-[11px] text-ink">{{ t.id.slice(-8) }}</span>
              <StatusPill :label="TASK_STATE_META[t.state]?.label ?? t.state" :tone="TASK_STATE_META[t.state]?.tone ?? 'neutral'" />
            </div>
            <div class="mt-0.5 flex items-center gap-2 text-[10px] text-muted">
              <span class="font-mono">{{ t.currentStep }}/{{ t.totalSteps }}</span>
              <span>{{ formatTime(t.startedAt) }}</span>
            </div>
          </button>
        </div>
        <EmptyState v-else title="还没有训练任务" description="在「训练配置」页选择模型与数据集后创建任务。">
          <template #icon>
            <ListChecks :size="16" />
          </template>
        </EmptyState>
      </Panel>

      <div class="flex flex-col gap-3 lg:col-span-3">
        <Panel
          v-if="detail"
          :title="`训练监控 · ${detail.task.id.slice(-8)}`"
          :subtitle="`${detail.metrics.length} 个指标点 · ${detail.checkpoints.length} 个检查点`"
        >
          <template #actions>
            <button
              v-if="detail.task.state === 'COMPLETED'"
              class="ft-btn text-2xs"
              :disabled="busy"
              @click="exportAdapter(detail.task.id)"
            >
              导出 Adapter
            </button>
            <button
              v-if="detail.task.state === 'RUNNING' || detail.task.state === 'CHECKPOINTING'"
              class="ft-btn text-2xs text-bad"
              :disabled="busy"
              @click="stopTask(detail.task.id)"
            >
              <Square :size="11" /> 停止
            </button>
            <StatusPill
              :label="TASK_STATE_META[detail.task.state]?.label ?? detail.task.state"
              :tone="TASK_STATE_META[detail.task.state]?.tone ?? 'neutral'"
            />
          </template>

          <div class="mb-2 flex items-end justify-between">
            <div>
              <div class="ft-label">Loss</div>
              <div class="font-mono text-[18px] leading-tight text-ink">
                {{ lastLoss !== null ? lastLoss.toFixed(4) : '—' }}
              </div>
            </div>
            <div class="text-right text-2xs text-muted">
              <div>step {{ detail.task.currentStep }} / {{ detail.task.totalSteps }}</div>
              <div v-if="chart" class="font-mono">{{ chart.min.toFixed(3) }} ~ {{ chart.max.toFixed(3) }}</div>
            </div>
          </div>

          <div v-if="chart" class="rounded border border-line bg-surface p-2">
            <div class="mb-1 flex items-center gap-3 text-[10px] text-muted">
              <span class="flex items-center gap-1"><span class="h-[2px] w-3 bg-accent" />train loss</span>
              <span class="flex items-center gap-1"><span class="h-[2px] w-3 bg-ok" />eval loss</span>
            </div>
            <svg :viewBox="`0 0 ${chart.w} ${chart.h}`" class="h-[90px] w-full" preserveAspectRatio="none">
              <polyline :points="chart.train" fill="none" stroke="rgb(var(--ft-accent))" stroke-width="1.6" />
              <polyline :points="chart.eval" fill="none" stroke="rgb(var(--ft-ok))" stroke-width="1.6" stroke-dasharray="4 3" />
            </svg>
          </div>
          <p v-else class="py-4 text-center text-2xs text-muted">指标点不足，暂无曲线</p>

          <p v-if="detail.task.errorCode" class="mt-2 rounded border border-bad/35 bg-bad/5 px-2 py-1.5 text-2xs text-bad">
            {{ detail.task.errorCode }} · {{ detail.task.errorMessage }}
          </p>

          <div class="mt-3">
            <div class="ft-label mb-1">检查点</div>
            <div v-if="detail.checkpoints.length" class="flex flex-wrap gap-1.5">
              <span
                v-for="c in detail.checkpoints"
                :key="c.id"
                class="rounded border border-line px-1.5 py-[1px] font-mono text-[10px] text-muted"
                :title="c.path"
              >
                step {{ c.step }} · {{ c.resumable ? '可恢复' : '不可恢复' }}
              </span>
            </div>
            <p v-else class="text-2xs text-muted">尚未产生检查点（每 save_steps 保存一次）</p>
          </div>

          <div class="mt-3">
            <div class="ft-label mb-1">训练日志（尾部）</div>
            <pre class="max-h-[220px] overflow-auto rounded border border-line bg-surface p-2 ft-mono text-muted">{{
              detail.logTail.slice(-40).join('\n') || '（暂无日志）'
            }}</pre>
          </div>
        </Panel>

        <Panel v-else title="训练监控">
          <EmptyState title="选择左侧任务查看指标" description="曲线与日志来自真实训练事件，不是模拟数据。" />
        </Panel>
      </div>
    </div>
  </div>
</template>
