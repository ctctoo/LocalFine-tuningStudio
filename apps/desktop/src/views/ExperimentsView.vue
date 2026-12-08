<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { FlaskConical, GitCompareArrows, RefreshCw } from 'lucide-vue-next';
import type { ExperimentRecordDTO } from '@ft/protocol';
import Panel from '@/components/Panel.vue';
import EmptyState from '@/components/EmptyState.vue';
import { api } from '@/api/client';
import { formatTime } from '@/utils/format';

const experiments = ref<ExperimentRecordDTO[]>([]);
const selected = ref<string[]>([]);
const loading = ref(false);

onMounted(load);

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await api<{ experiments: ExperimentRecordDTO[] }>('/api/experiments');
    experiments.value = data.experiments;
    if (selected.value.length === 0 && data.experiments.length > 0) {
      selected.value = data.experiments.slice(0, 2).map((e) => e.id);
    }
  } finally {
    loading.value = false;
  }
}

function toggle(id: string): void {
  const i = selected.value.indexOf(id);
  if (i >= 0) selected.value.splice(i, 1);
  else if (selected.value.length < 2) selected.value.push(id);
  else selected.value = [selected.value[1] as string, id];
}

const compared = computed(() => {
  const out: { label: string; a: string; b: string; diff: boolean }[] = [];
  const [a, b] = selected.value.map((id) => experiments.value.find((e) => e.id === id));
  if (!a || !b) return out;
  const baseA = (a.config.base ?? {}) as Record<string, unknown>;
  const baseB = (b.config.base ?? {}) as Record<string, unknown>;
  const loraA = (a.config.lora ?? {}) as Record<string, unknown>;
  const loraB = (b.config.lora ?? {}) as Record<string, unknown>;
  const rows: [string, unknown, unknown][] = [
    ['最终 loss', a.finalLoss?.toFixed(4) ?? '—', b.finalLoss?.toFixed(4) ?? '—'],
    ['最佳 eval loss', a.bestEvalLoss?.toFixed(4) ?? '—', b.bestEvalLoss?.toFixed(4) ?? '—'],
    ['方法 / 引擎', `${a.method} · ${a.engine}`, `${b.method} · ${b.engine}`],
    ['模型', a.modelName ?? '—', b.modelName ?? '—'],
    ['数据集', a.datasetName ?? '—', b.datasetName ?? '—'],
    ['环境', a.environmentName ?? '—', b.environmentName ?? '—'],
    ['epochs', baseA.epochs ?? '—', baseB.epochs ?? '—'],
    ['batch size', baseA.batchSize ?? '—', baseB.batchSize ?? '—'],
    ['grad accum', baseA.gradAccum ?? '—', baseB.gradAccum ?? '—'],
    ['learning rate', baseA.learningRate ?? '—', baseB.learningRate ?? '—'],
    ['max seq len', baseA.maxSeqLen ?? '—', baseB.maxSeqLen ?? '—'],
    ['LoRA rank', loraA.rank ?? '—', loraB.rank ?? '—'],
    ['LoRA alpha', loraA.alpha ?? '—', loraB.alpha ?? '—'],
  ];
  for (const [label, va, vb] of rows) {
    out.push({ label, a: String(va), b: String(vb), diff: String(va) !== String(vb) });
  }
  return out;
});
</script>

<template>
  <div class="mx-auto w-full max-w-[1180px] px-5 py-4">
    <Panel title="实验记录" :subtitle="`${experiments.length} 条 · 训练完成时自动归档完整配置与环境快照`">
      <template #actions>
        <button class="ft-btn ft-btn-ghost h-[26px] w-[26px] p-0" title="刷新" :disabled="loading" @click="load">
          <RefreshCw :size="12" :class="loading ? 'animate-spin' : ''" />
        </button>
      </template>

      <div v-if="experiments.length" class="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <div class="rounded border border-line bg-surface">
          <table class="ft-table">
            <thead>
              <tr>
                <th class="w-[30px]"></th>
                <th>任务</th>
                <th class="w-[72px]">最终 loss</th>
                <th class="w-[80px]">eval loss</th>
                <th class="w-[110px]">时间</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="e in experiments"
                :key="e.id"
                class="cursor-pointer"
                :class="selected.includes(e.id) ? 'bg-accent/5' : ''"
                @click="toggle(e.id)"
              >
                <td>
                  <input type="checkbox" :checked="selected.includes(e.id)" class="h-3 w-3 accent-current" @click.stop="toggle(e.id)" />
                </td>
                <td>
                  <div class="font-mono text-[11px] text-ink">{{ e.taskId.slice(-8) }}</div>
                  <div class="truncate text-[10px] text-muted">{{ e.modelName ?? '—' }} · {{ e.datasetName ?? '—' }}</div>
                </td>
                <td class="font-mono text-[11px] text-ink">{{ e.finalLoss?.toFixed(4) ?? '—' }}</td>
                <td class="font-mono text-[11px] text-ok">{{ e.bestEvalLoss?.toFixed(4) ?? '—' }}</td>
                <td class="text-[10px] text-muted">{{ formatTime(e.createdAt) }}</td>
              </tr>
            </tbody>
          </table>
          <p class="border-t border-line px-3 py-1.5 text-[10px] text-muted">点选两条记录进行对比（最多两条）</p>
        </div>

        <div>
          <div class="mb-2 flex items-center gap-1.5 text-xs font-medium text-ink">
            <GitCompareArrows :size="13" class="text-muted" />
            参数对比
          </div>
          <div v-if="compared.length" class="overflow-hidden rounded border border-line bg-surface">
            <div class="grid grid-cols-[1fr_1fr_1fr] border-b border-line bg-elevated px-2.5 py-1.5 text-[10px] text-muted">
              <span>项</span>
              <span class="truncate">A · {{ selected[0]?.slice(-6) }}</span>
              <span class="truncate">B · {{ selected[1]?.slice(-6) }}</span>
            </div>
            <div
              v-for="row in compared"
              :key="row.label"
              class="grid grid-cols-[1fr_1fr_1fr] border-b border-line/60 px-2.5 py-1.5 text-[11px] last:border-0"
              :class="row.diff ? '' : 'text-muted'"
            >
              <span class="text-muted">{{ row.label }}</span>
              <span class="truncate font-mono" :class="row.diff ? 'text-ink' : ''" :title="row.a">{{ row.a }}</span>
              <span class="truncate font-mono" :class="row.diff ? 'text-ink' : ''" :title="row.b">{{ row.b }}</span>
            </div>
          </div>
          <EmptyState v-else title="选择两条实验" description="勾选或点击左侧两条记录，查看参数与结果差异。" />
        </div>
      </div>

      <EmptyState v-else title="暂无实验记录" description="训练完成后会自动归档：完整配置 + 环境快照 + 数据集版本 + 最终与最佳验证 loss。">
        <template #icon>
          <FlaskConical :size="16" />
        </template>
      </EmptyState>
    </Panel>
  </div>
</template>
