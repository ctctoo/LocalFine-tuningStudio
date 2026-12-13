<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { Gauge, RefreshCw, Square } from 'lucide-vue-next';
import type { DatasetDTO, EnvironmentDTO, EvaluationDTO, ModelDTO } from '@ft/protocol';
import Panel from '@/components/Panel.vue';
import EmptyState from '@/components/EmptyState.vue';
import StatusPill from '@/components/StatusPill.vue';
import { api } from '@/api/client';
import { useSystemStore } from '@/stores/system';
import { useUiStore } from '@/stores/ui';
import { TASK_STATE_META, formatTime } from '@/utils/format';

interface EvalDetail {
  evaluation: EvaluationDTO;
  logTail: string[];
}

const system = useSystemStore();
const ui = useUiStore();

const evaluations = ref<EvaluationDTO[]>([]);
const detail = ref<EvalDetail | null>(null);
const models = ref<ModelDTO[]>([]);
const datasets = ref<DatasetDTO[]>([]);
const environments = ref<EnvironmentDTO[]>([]);

const source = ref<'task' | 'custom'>('task');
const taskId = ref('');
const modelId = ref('');
const environmentId = ref('');
const datasetId = ref('');
const adapterModelId = ref('');
const maxLen = ref(128);
const genCount = ref(2);
const compareBase = ref(true);
const sampleVariant = ref<'base' | 'adapter'>('adapter');

const starting = ref(false);
const busy = ref(false);
let timer: number | null = null;

const completedTasks = computed(() => system.tasks.filter((t) => t.state === 'COMPLETED'));
const baseModels = computed(() => models.value.filter((m) => m.kind === 'base' || m.kind === 'merged'));
const adapterModels = computed(() => models.value.filter((m) => m.kind === 'lora_adapter'));
const readyEnvironments = computed(() => environments.value.filter((e) => e.status === 'ready'));

onMounted(async () => {
  await Promise.all([system.loadTasks(), loadEvaluations(), loadOptions()]);
  const first = evaluations.value[0];
  if (first) await refresh(first.id);
  timer = window.setInterval(() => {
    if (!evaluations.value.some((e) => e.state === 'RUNNING' || e.state === 'CREATED')) return;
    void loadEvaluations();
    const id = detail.value?.evaluation.id;
    if (id) void refresh(id);
  }, 3000);
});

onUnmounted(() => {
  if (timer !== null) window.clearInterval(timer);
});

async function loadOptions(): Promise<void> {
  try {
    const [m, d, e] = await Promise.all([
      api<{ models: ModelDTO[] }>('/api/models'),
      api<{ datasets: DatasetDTO[] }>('/api/datasets'),
      api<{ environments: EnvironmentDTO[] }>('/api/environments'),
    ]);
    models.value = m.models;
    datasets.value = d.datasets;
    environments.value = e.environments;
    taskId.value = completedTasks.value[0]?.id ?? '';
    modelId.value = baseModels.value[0]?.id ?? '';
    environmentId.value = readyEnvironments.value[0]?.id ?? '';
    datasetId.value = datasets.value[0]?.id ?? '';
  } catch {
    /* 选项加载失败不阻塞页面 */
  }
}

async function loadEvaluations(): Promise<void> {
  try {
    const data = await api<{ evaluations: EvaluationDTO[] }>('/api/evaluations');
    evaluations.value = data.evaluations;
  } catch {
    /* 列表属于非关键路径 */
  }
}

async function refresh(id: string): Promise<void> {
  try {
    detail.value = await api<EvalDetail>(`/api/evaluations/${id}`);
    const variants = detail.value.evaluation.results?.variants ?? [];
    sampleVariant.value = variants.some((v) => v.variant === 'adapter') ? 'adapter' : 'base';
  } catch {
    detail.value = null;
  }
}

async function startEval(): Promise<void> {
  starting.value = true;
  try {
    const payload =
      source.value === 'task'
        ? { taskId: taskId.value, maxLen: maxLen.value, genCount: genCount.value, compareBase: compareBase.value }
        : {
            modelId: modelId.value,
            environmentId: environmentId.value,
            datasetId: datasetId.value,
            ...(adapterModelId.value ? { adapterModelId: adapterModelId.value } : {}),
            maxLen: maxLen.value,
            genCount: genCount.value,
            compareBase: compareBase.value,
          };
    const data = await api<{ evaluation: EvaluationDTO }>('/api/evaluations', { method: 'POST', json: payload });
    ui.toast('ok', '评估已启动', 'base / adapter 将在验证集上顺序执行');
    await loadEvaluations();
    await refresh(data.evaluation.id);
  } catch (e) {
    ui.toast('bad', '评估启动失败', (e as Error).message);
  } finally {
    starting.value = false;
  }
}

async function stopEval(id: string): Promise<void> {
  busy.value = true;
  try {
    await api(`/api/evaluations/${id}/stop`, { method: 'POST' });
    ui.toast('ok', '已请求停止评估');
    await refresh(id);
    await loadEvaluations();
  } catch (e) {
    ui.toast('bad', '停止失败', (e as Error).message);
  } finally {
    busy.value = false;
  }
}

const variants = computed(() => detail.value?.evaluation.results?.variants ?? []);
const baseResult = computed(() => variants.value.find((v) => v.variant === 'base') ?? null);
const adapterResult = computed(() => variants.value.find((v) => v.variant === 'adapter') ?? null);

const compared = computed(() => {
  const b = baseResult.value;
  const a = adapterResult.value;
  if (!b && !a) return [];
  const rows: { label: string; base: string; adapter: string; delta: string }[] = [];
  const fmt = (v: number | undefined, digits = 4) => (typeof v === 'number' ? v.toFixed(digits) : '—');
  const delta = (bv: number | undefined, av: number | undefined) =>
    typeof bv === 'number' && typeof av === 'number' ? (av - bv >= 0 ? '+' : '') + (av - bv).toFixed(4) : '—';
  rows.push({ label: '样本数', base: fmt(b?.samples, 0), adapter: fmt(a?.samples, 0), delta: '—' });
  rows.push({ label: 'full loss', base: fmt(b?.fullLoss), adapter: fmt(a?.fullLoss), delta: delta(b?.fullLoss, a?.fullLoss) });
  rows.push({ label: 'response loss', base: fmt(b?.responseLoss), adapter: fmt(a?.responseLoss), delta: delta(b?.responseLoss, a?.responseLoss) });
  rows.push({ label: 'response ppl', base: fmt(b?.responsePpl, 2), adapter: fmt(a?.responsePpl, 2), delta: '—' });
  rows.push({ label: '耗时 (s)', base: fmt(b?.elapsed, 1), adapter: fmt(a?.elapsed, 1), delta: '—' });
  return rows;
});

const generationPairs = computed(() => {
  const gens = detail.value?.evaluation.results?.generations ?? [];
  const indexes = [...new Set(gens.map((g) => g.index))].sort((x, y) => x - y);
  return indexes.map((index) => ({
    index,
    instruction: gens.find((g) => g.index === index)?.instruction ?? '',
    base: gens.find((g) => g.index === index && g.variant === 'base')?.generated ?? null,
    adapter: gens.find((g) => g.index === index && g.variant === 'adapter')?.generated ?? null,
  }));
});

const sampleRows = computed(() => {
  const v = variants.value.find((x) => x.variant === sampleVariant.value);
  return v?.perSample ?? [];
});

const canStart = computed(() => {
  if (starting.value) return false;
  if (evaluations.value.some((e) => e.state === 'RUNNING' || e.state === 'CREATED')) return false;
  if (system.tasks.some((t) => t.state === 'RUNNING' || t.state === 'CHECKPOINTING' || t.state === 'QUEUED')) return false;
  return source.value === 'task' ? Boolean(taskId.value) : Boolean(modelId.value && environmentId.value && datasetId.value);
});
</script>

<template>
  <div class="mx-auto w-full max-w-[1180px] px-5 py-4">
    <div class="grid grid-cols-1 gap-3 lg:grid-cols-5">
      <div class="flex flex-col gap-3 lg:col-span-2">
        <Panel title="发起评估" subtitle="在验证集上真实前向计算 loss，并对比生成结果" dense>
          <div class="flex flex-col gap-2 px-3 py-2.5">
            <div class="flex gap-1.5">
              <button
                class="ft-btn flex-1 text-2xs"
                :class="source === 'task' ? 'border-accent/70 bg-accent/10 text-accent' : 'ft-btn-ghost'"
                @click="source = 'task'"
              >
                从训练任务
              </button>
              <button
                class="ft-btn flex-1 text-2xs"
                :class="source === 'custom' ? 'border-accent/70 bg-accent/10 text-accent' : 'ft-btn-ghost'"
                @click="source = 'custom'"
              >
                自定义
              </button>
            </div>

            <template v-if="source === 'task'">
              <label class="ft-label">已完成的训练任务</label>
              <select v-model="taskId" class="ft-input">
                <option v-for="t in completedTasks" :key="t.id" :value="t.id">
                  {{ t.id.slice(-8) }} · {{ formatTime(t.finishedAt) }}
                </option>
                <option v-if="!completedTasks.length" value="" disabled>暂无已完成任务</option>
              </select>
              <p class="text-[10px] text-muted">自动使用任务的模型、环境、Adapter 与验证集。</p>
            </template>
            <template v-else>
              <label class="ft-label">基座模型</label>
              <select v-model="modelId" class="ft-input">
                <option v-for="m in baseModels" :key="m.id" :value="m.id">{{ m.name }}</option>
              </select>
              <label class="ft-label">环境</label>
              <select v-model="environmentId" class="ft-input">
                <option v-for="e in readyEnvironments" :key="e.id" :value="e.id">{{ e.name }}</option>
              </select>
              <label class="ft-label">数据集（用最新版本的验证集）</label>
              <select v-model="datasetId" class="ft-input">
                <option v-for="d in datasets" :key="d.id" :value="d.id">{{ d.name }}</option>
              </select>
              <label class="ft-label">LoRA Adapter（可选）</label>
              <select v-model="adapterModelId" class="ft-input">
                <option value="">不加载 Adapter（仅评估基座）</option>
                <option v-for="m in adapterModels" :key="m.id" :value="m.id">{{ m.name }}</option>
              </select>
            </template>

            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="ft-label">max length</label>
                <input v-model.number="maxLen" type="number" min="16" max="4096" class="ft-input" />
              </div>
              <div>
                <label class="ft-label">生成条数</label>
                <input v-model.number="genCount" type="number" min="0" max="20" class="ft-input" />
              </div>
            </div>
            <label class="flex items-center gap-1.5 text-[11px] text-muted">
              <input v-model="compareBase" type="checkbox" class="h-3 w-3 accent-current" />
              同时评估基座（base vs adapter 对比）
            </label>

            <button class="ft-btn text-2xs" :disabled="!canStart" @click="startEval">
              {{ starting ? '启动中…' : '开始评估' }}
            </button>
            <p v-if="!canStart && !starting" class="text-[10px] text-muted">
              训练或评估运行中不可发起；自定义模式需选齐模型 / 环境 / 数据集。
            </p>
          </div>
        </Panel>

        <Panel title="评估记录" :subtitle="`${evaluations.length} 条`" dense>
          <template #actions>
            <button class="ft-btn ft-btn-ghost h-[24px] w-[24px] p-0" title="刷新" @click="loadEvaluations()">
              <RefreshCw :size="11" />
            </button>
          </template>
          <div v-if="evaluations.length" class="max-h-[400px] overflow-y-auto">
            <button
              v-for="e in evaluations"
              :key="e.id"
              class="block w-full border-b border-line/60 px-3 py-2 text-left last:border-0 hover:bg-surface"
              :class="detail?.evaluation.id === e.id ? 'bg-surface' : ''"
              @click="refresh(e.id)"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="truncate font-mono text-[11px] text-ink">{{ e.id.slice(-8) }}</span>
                <StatusPill :label="TASK_STATE_META[e.state]?.label ?? e.state" :tone="TASK_STATE_META[e.state]?.tone ?? 'neutral'" />
              </div>
              <div class="mt-0.5 truncate text-[10px] text-muted">
                {{ e.modelName ?? '—' }} · {{ e.datasetName ?? '—' }} · {{ formatTime(e.createdAt) }}
              </div>
            </button>
          </div>
          <EmptyState v-else title="还没有评估" description="从已完成的训练任务发起，或自定义模型与数据集。">
            <template #icon>
              <Gauge :size="16" />
            </template>
          </EmptyState>
        </Panel>
      </div>

      <div class="flex flex-col gap-3 lg:col-span-3">
        <Panel
          v-if="detail"
          :title="`评估详情 · ${detail.evaluation.id.slice(-8)}`"
          :subtitle="`${detail.evaluation.modelName ?? '—'} · ${detail.evaluation.datasetName ?? '—'} · ${detail.evaluation.environmentName ?? '—'}`"
        >
          <template #actions>
            <button
              v-if="detail.evaluation.state === 'RUNNING'"
              class="ft-btn text-2xs text-bad"
              :disabled="busy"
              @click="stopEval(detail.evaluation.id)"
            >
              <Square :size="11" /> 停止
            </button>
            <StatusPill
              :label="TASK_STATE_META[detail.evaluation.state]?.label ?? detail.evaluation.state"
              :tone="TASK_STATE_META[detail.evaluation.state]?.tone ?? 'neutral'"
            />
          </template>

          <p v-if="detail.evaluation.errorCode" class="mb-2 rounded border border-bad/35 bg-bad/5 px-2 py-1.5 text-2xs text-bad">
            {{ detail.evaluation.errorCode }} · {{ detail.evaluation.errorMessage }}
          </p>

          <div v-if="compared.length" class="overflow-hidden rounded border border-line bg-surface">
            <div class="grid grid-cols-[1fr_1fr_1fr_1fr] border-b border-line bg-elevated px-2.5 py-1.5 text-[10px] text-muted">
              <span>指标</span>
              <span>base</span>
              <span>adapter</span>
              <span>Δ (adapter − base)</span>
            </div>
            <div
              v-for="row in compared"
              :key="row.label"
              class="grid grid-cols-[1fr_1fr_1fr_1fr] border-b border-line/60 px-2.5 py-1.5 text-[11px] last:border-0"
            >
              <span class="text-muted">{{ row.label }}</span>
              <span class="font-mono text-ink">{{ row.base }}</span>
              <span class="font-mono text-ink">{{ row.adapter }}</span>
              <span class="font-mono" :class="row.delta.startsWith('-') ? 'text-ok' : 'text-muted'">{{ row.delta }}</span>
            </div>
          </div>
          <p v-else class="py-4 text-center text-2xs text-muted">
            {{ detail.evaluation.state === 'RUNNING' ? '评估运行中，结果将在每个变体完成后出现…' : '暂无结果' }}
          </p>

          <div v-if="generationPairs.length" class="mt-3">
            <div class="ft-label mb-1">生成对比（相同 prompt 模板，贪心解码）</div>
            <div v-for="pair in generationPairs" :key="pair.index" class="mb-2 rounded border border-line bg-surface p-2">
              <div class="mb-1 truncate text-[10px] text-muted" :title="pair.instruction">
                #{{ pair.index }} · {{ pair.instruction || '（对话样本）' }}
              </div>
              <div class="grid grid-cols-1 gap-2 md:grid-cols-2">
                <div v-if="pair.base !== null">
                  <div class="mb-0.5 text-[10px] font-medium text-muted">base</div>
                  <pre class="max-h-[120px] overflow-auto whitespace-pre-wrap ft-mono text-ink">{{ pair.base }}</pre>
                </div>
                <div v-if="pair.adapter !== null">
                  <div class="mb-0.5 text-[10px] font-medium text-accent">adapter</div>
                  <pre class="max-h-[120px] overflow-auto whitespace-pre-wrap ft-mono text-ink">{{ pair.adapter }}</pre>
                </div>
              </div>
            </div>
          </div>

          <div v-if="sampleRows.length" class="mt-3">
            <div class="mb-1 flex items-center justify-between">
              <div class="ft-label">逐样本 loss</div>
              <div class="flex gap-1">
                <button
                  v-for="v in variants"
                  :key="v.variant"
                  class="ft-btn ft-btn-ghost h-[20px] px-1.5 text-[10px]"
                  :class="sampleVariant === v.variant ? 'text-accent' : ''"
                  @click="sampleVariant = v.variant"
                >
                  {{ v.variant }}
                </button>
              </div>
            </div>
            <div class="max-h-[220px] overflow-auto rounded border border-line bg-surface">
              <table class="ft-table">
                <thead>
                  <tr>
                    <th class="w-[36px]">#</th>
                    <th>指令</th>
                    <th class="w-[70px]">prompt tok</th>
                    <th class="w-[70px]">answer tok</th>
                    <th class="w-[80px]">full loss</th>
                    <th class="w-[90px]">response loss</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="s in sampleRows" :key="s.index">
                    <td class="font-mono text-[10px]">{{ s.index }}</td>
                    <td class="max-w-[220px] truncate text-[10px]" :title="s.instruction">{{ s.instruction || '（对话样本）' }}</td>
                    <td class="font-mono text-[10px]">{{ s.promptTokens }}</td>
                    <td class="font-mono text-[10px]">{{ s.answerTokens }}</td>
                    <td class="font-mono text-[10px]">{{ s.fullLoss.toFixed(4) }}</td>
                    <td class="font-mono text-[10px]">{{ s.responseLoss.toFixed(4) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div class="mt-3">
            <div class="ft-label mb-1">评估日志（尾部）</div>
            <pre class="max-h-[180px] overflow-auto rounded border border-line bg-surface p-2 ft-mono text-muted">{{
              detail.logTail.slice(-40).join('\n') || '（暂无日志）'
            }}</pre>
          </div>
        </Panel>

        <Panel v-else title="评估详情">
          <EmptyState title="选择左侧评估查看结果" description="所有 loss 都是验证集上 teacher-forcing 前向的真实计算，不是字符串相似度。" />
        </Panel>
      </div>
    </div>
  </div>
</template>