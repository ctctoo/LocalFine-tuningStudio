<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { AlertTriangle, Boxes, FolderSearch, Layers, MessageSquare, RefreshCw, Trash2, Upload } from 'lucide-vue-next';
import Panel from '@/components/Panel.vue';
import EmptyState from '@/components/EmptyState.vue';
import StatusPill from '@/components/StatusPill.vue';
import { useModelStore } from '@/stores/models';
import { useUiStore } from '@/stores/ui';
import { useEnvironmentStore } from '@/stores/environments';
import { api } from '@/api/client';
import { MODEL_KIND_META, formatBytes, formatParams, formatTime } from '@/utils/format';

const models = useModelStore();
const ui = useUiStore();const importPath = ref('');
const importDistro = ref('Ubuntu');
const expanded = ref<string | null>(null);
const envStore = useEnvironmentStore();

interface ArchProbeResult {
  ok: boolean;
  supported: boolean | null;
  configClass: string | null;
  causalClass: string | null;
  transformers: string | null;
  reason?: string;
  detail?: string;
}

/** 架构能否训练：交给 transformers 的映射表回答，不靠架构名猜。 */
const probing = ref<string | null>(null);
const probeResults = ref<Record<string, { summary: string; probe: ArchProbeResult }>>({});

async function probeTrainable(m: { id: string }): Promise<void> {
  probing.value = m.id;
  try {
    const data = await api<{ probe: ArchProbeResult; summary: string }>(`/api/models/${m.id}/probe-trainable`, {
      method: 'POST',
      json: {},
    });
    probeResults.value[m.id] = { summary: data.summary, probe: data.probe };
    ui.toast(
      data.probe.supported === true ? 'ok' : data.probe.supported === false ? 'warn' : 'info',
      '架构探测完成',
      data.summary,
    );
  } catch (e) {
    ui.toast('bad', '探测失败', (e as Error).message);
  } finally {
    probing.value = null;
  }
}

interface MergeJob {
  id: string;
  state: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  stage: string;
  progress: number;
  message: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  resultModelId: string | null;
  baseName: string;
  adapterName: string;
  outputPath: string;
  warnings: string[];
}

const merging = ref(false);
const mergeAdapter = ref<{ id: string; name: string; baseModel: string | null } | null>(null);
const mergeBaseId = ref('');
const mergeEnvId = ref('');
const mergeDtype = ref<'bfloat16' | 'float16' | 'float32'>('bfloat16');
const mergeJob = ref<MergeJob | null>(null);
let pollTimer: ReturnType<typeof setTimeout> | null = null;

const baseCandidates = computed(() => models.items.filter((m) => m.kind !== 'lora_adapter'));

function openMerge(m: { id: string; name: string; adapter: { baseModel: string | null } | null }): void {
  mergeAdapter.value = { id: m.id, name: m.name, baseModel: m.adapter?.baseModel ?? null };
  mergeJob.value = null;
  const readyEnv = envStore.items.find((e) => e.status === 'ready');
  mergeEnvId.value = readyEnv?.id ?? '';
  // 优先选与 adapter 记录一致的基座
  const hint = (m.adapter?.baseModel ?? '').toLowerCase();
  const matched = baseCandidates.value.find((b) => hint && (b.path.toLowerCase().includes(hint) || hint.includes(b.name.toLowerCase())));
  mergeBaseId.value = matched?.id ?? baseCandidates.value[0]?.id ?? '';
}

async function startMerge(): Promise<void> {
  if (!mergeAdapter.value) return;
  if (!mergeBaseId.value) {
    ui.toast('warn', '请选择基座模型');
    return;
  }
  merging.value = true;
  try {
    const data = await api<{ merge: MergeJob }>('/api/merges', {
      method: 'POST',
      json: {
        adapterModelId: mergeAdapter.value.id,
        baseModelId: mergeBaseId.value,
        ...(mergeEnvId.value ? { environmentId: mergeEnvId.value } : {}),
        dtype: mergeDtype.value,
      },
    });
    mergeJob.value = data.merge;
    ui.toast('ok', '合并已开始', `${data.merge.baseName} + ${data.merge.adapterName}`);
    schedulePoll(data.merge.id);
  } catch (e) {
    ui.toast('bad', '合并启动失败', (e as Error).message);
  } finally {
    merging.value = false;
  }
}

function schedulePoll(id: string): void {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    try {
      const data = await api<{ merge: MergeJob }>(`/api/merges/${encodeURIComponent(id)}`);
      mergeJob.value = data.merge;
      if (data.merge.state === 'QUEUED' || data.merge.state === 'RUNNING') {
        schedulePoll(id);
        return;
      }
      if (data.merge.state === 'COMPLETED') {
        await models.load();
        ui.toast('ok', '合并完成', '已作为新模型加入模型库');
      } else if (data.merge.state === 'FAILED') {
        ui.toast('bad', '合并失败', data.merge.errorMessage ?? undefined);
      }
    } catch {
      // 静默重试一次，避免瞬时错误打断
      pollTimer = setTimeout(() => schedulePoll(id), 2000);
    }
  }, 1200);
}

interface CompareAnswer {
  variant: string;
  index: number;
  prompt: string;
  answer: string;
  newTokens: number;
  elapsedSeconds: number;
  tokensPerSecond: number;
  error?: string;
}
interface CompareJob {
  id: string;
  state: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  stage: string;
  progress: number;
  answers: CompareAnswer[];
  errorCode: string | null;
  errorMessage: string | null;
  baseName: string;
  adapterName: string | null;
}

const compareAdapter = ref<{ id: string; name: string; baseModel: string | null } | null>(null);
const compareBaseId = ref('');
const compareEnvId = ref('');
const comparePrompts = ref('');
const compareMaxNew = ref(96);
const compareTemperature = ref(0);
const compareTopP = ref(0.95);
const compareRepetition = ref(1.0);
const compareTemplate = ref<'auto' | 'alpaca'>('auto');
const compareJob = ref<CompareJob | null>(null);
const comparing = ref(false);
let compareTimer: ReturnType<typeof setTimeout> | null = null;

function openCompare(m: { id: string; name: string; adapter: { baseModel: string | null } | null }): void {
  compareAdapter.value = { id: m.id, name: m.name, baseModel: m.adapter?.baseModel ?? null };
  compareJob.value = null;
  const readyEnv = envStore.items.find((e) => e.status === 'ready');
  compareEnvId.value = readyEnv?.id ?? '';
  // 默认用 adapter 训练时的基座：配错的组合会得到毫无意义的输出
  const hint = (m.adapter?.baseModel ?? '').toLowerCase();
  const matched = hint
    ? baseCandidates.value.find((b) => {
        const p = b.path.toLowerCase();
        return p === hint || p.startsWith(hint) || hint.startsWith(p);
      })
    : undefined;
  const plainBase = baseCandidates.value.find((b) => b.kind === 'base');
  compareBaseId.value = matched?.id ?? plainBase?.id ?? baseCandidates.value[0]?.id ?? '';
  if (!comparePrompts.value) comparePrompts.value = '';
}

const compareMismatch = computed(() => {
  const hint = compareAdapter.value?.baseModel;
  if (!hint) return false;
  const selected = models.items.find((b) => b.id === compareBaseId.value);
  if (!selected) return false;
  const a = hint.toLowerCase();
  const b = selected.path.toLowerCase();
  return !(a === b || a.startsWith(b) || b.startsWith(a) || b.includes(a) || a.includes(b));
});

const compareRows = computed(() => {
  const answers = compareJob.value?.answers ?? [];
  const byIndex = new Map<number, { prompt: string; base?: CompareAnswer; adapter?: CompareAnswer }>();
  for (const a of answers) {
    if (typeof a.index !== 'number') continue;
    const row = byIndex.get(a.index) ?? { prompt: a.prompt };
    if (a.variant === 'base') row.base = a;
    else if (a.variant === 'adapter') row.adapter = a;
    byIndex.set(a.index, row);
  }
  return [...byIndex.entries()].sort((x, y) => x[0] - y[0]).map(([, v]) => v);
});

async function startCompare(): Promise<void> {
  if (!compareAdapter.value) return;
  if (!compareBaseId.value) {
    ui.toast('warn', '请选择基座模型');
    return;
  }
  const prompts = comparePrompts.value
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (prompts.length === 0) {
    ui.toast('warn', '请输入至少一个 Prompt', '多个 Prompt 之间用空行分隔');
    return;
  }
  comparing.value = true;
  try {
    const data = await api<{ comparison: CompareJob }>('/api/comparisons', {
      method: 'POST',
      json: {
        baseModelId: compareBaseId.value,
        adapterModelId: compareAdapter.value.id,
        ...(compareEnvId.value ? { environmentId: compareEnvId.value } : {}),
        prompts,
        maxNewTokens: compareMaxNew.value,
        temperature: compareTemperature.value,
        topP: compareTopP.value,
        repetitionPenalty: compareRepetition.value,
        template: compareTemplate.value,
      },
    });
    compareJob.value = data.comparison;
    pollCompare(data.comparison.id);
  } catch (e) {
    ui.toast('bad', '对比失败', (e as Error).message);
  } finally {
    comparing.value = false;
  }
}

function pollCompare(id: string): void {
  if (compareTimer) clearTimeout(compareTimer);
  compareTimer = setTimeout(async () => {
    try {
      const data = await api<{ comparison: CompareJob }>(`/api/comparisons/${encodeURIComponent(id)}`);
      compareJob.value = data.comparison;
      if (data.comparison.state === 'QUEUED' || data.comparison.state === 'RUNNING') {
        pollCompare(id);
        return;
      }
      if (data.comparison.state === 'FAILED') {
        ui.toast('bad', '对比失败', data.comparison.errorMessage ?? undefined);
      }
    } catch {
      compareTimer = setTimeout(() => pollCompare(id), 2000);
    }
  }, 1200);
}

onMounted(() => models.load());

async function doImport(): Promise<void> {
  const p = importPath.value.trim();
  if (!p) {
    ui.toast('warn', '请输入模型目录路径');
    return;
  }
  const distro = p.startsWith('/') ? importDistro.value.trim() : undefined;
  const model = await models.importModel(p, undefined, distro);
  if (model) {
    ui.toast('ok', `已导入 ${model.name}`, `${MODEL_KIND_META[model.kind]?.label ?? model.kind} · ${formatParams(model.paramsCount)} 参数`);
    importPath.value = '';
  } else {
    ui.toast('bad', '导入失败', models.error ?? undefined);
  }
}

async function doRemove(id: string, name: string): Promise<void> {
  if (!window.confirm(`从库中移除 ${name}？只删除记录，不删除磁盘文件。`)) return;
  const ok = await models.remove(id);
  if (ok) ui.toast('ok', '已移除记录', name);
  else ui.toast('bad', '移除失败', models.error ?? undefined);
}

function toggleExpand(id: string): void {
  expanded.value = expanded.value === id ? null : id;
}
</script>

<template>
  <div class="mx-auto w-full max-w-[1180px] px-5 py-4">
    <Panel title="模型库" :subtitle="`${models.items.length} 个模型 · 只记录元数据，不复制权重文件`">
      <template #actions>
        <button class="ft-btn ft-btn-ghost h-[26px] w-[26px] p-0" title="刷新" @click="models.load()">
          <RefreshCw :size="12" />
        </button>
      </template>

      <div class="mb-3 flex flex-wrap items-center gap-2">
        <div class="relative min-w-[320px] flex-1">
          <FolderSearch :size="13" class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
          <input
            v-model="importPath"
            class="ft-input pl-8 font-mono"
            placeholder="路径：D:\models\Qwen 或 /home/chan/models/Qwen（WSL）"
            @keyup.enter="doImport"
          />
        </div>
        <input
          v-model="importDistro"
          class="ft-input w-[112px] font-mono"
          title="WSL 发行版名（导入 /home/... 路径时需要）"
          placeholder="WSL 发行版"
        />
        <button class="ft-btn ft-btn-primary text-2xs" :disabled="models.busy" @click="doImport">
          <Upload :size="12" /> {{ models.busy ? '导入中…' : '导入模型' }}
        </button>
      </div>
      <p class="mb-3 text-[10px] leading-relaxed text-muted">
        导入会真实读取目录内容：解析 config.json、权重分片与 tokenizer 文件；缺少关键文件会直接报错，不会用目录名猜测类型。<br />
        WSL 内的模型（<span class="font-mono">/home/...</span>）通过 UNC 只读映射解析，训练时仍使用 Linux 路径。
      </p>

      <!-- Prompt 回答对比 -->
      <div v-if="compareAdapter" class="mb-3 rounded-md border border-line bg-surface p-3">
        <div class="mb-2 flex items-center justify-between">
          <div class="flex items-center gap-1.5 text-2xs text-ink">
            <MessageSquare :size="12" />
            同一 Prompt 分别用基座与 <span class="font-mono">{{ compareAdapter.name }}</span> 生成，直接对比回答
          </div>
          <button class="ft-btn ft-btn-ghost text-2xs" @click="compareAdapter = null; compareJob = null">关闭</button>
        </div>

        <div class="grid gap-3 sm:grid-cols-[1fr_1fr_260px]">
          <label class="block">
            <span class="ft-label">基座模型</span>
            <select v-model="compareBaseId" class="ft-input mt-1">
              <option value="" disabled>请选择基座</option>
              <option v-for="b in baseCandidates" :key="b.id" :value="b.id">{{ b.name }}</option>
            </select>
          </label>
          <label class="block">
            <span class="ft-label">运行环境</span>
            <select v-model="compareEnvId" class="ft-input mt-1">
              <option value="" disabled>请选择环境</option>
              <option v-for="e in envStore.items.filter((x) => x.status === 'ready')" :key="e.id" :value="e.id">
                {{ e.name }}（Python {{ e.pythonVersion ?? '?' }}）
              </option>
            </select>
          </label>
          <div class="grid grid-cols-2 gap-2">
            <label class="block">
              <span class="ft-label">最大新 token</span>
              <input v-model.number="compareMaxNew" type="number" min="1" max="1024" class="ft-input mt-1" />
            </label>
            <label class="block">
              <span class="ft-label">温度（0=贪心）</span>
              <input v-model.number="compareTemperature" type="number" min="0" max="2" step="0.1" class="ft-input mt-1" />
            </label>
            <label class="block">
              <span class="ft-label">Top-P</span>
              <input v-model.number="compareTopP" type="number" min="0.1" max="1" step="0.05" class="ft-input mt-1" />
            </label>
            <label class="block">
              <span class="ft-label">重复惩罚</span>
              <input v-model.number="compareRepetition" type="number" min="1" max="2" step="0.05" class="ft-input mt-1" />
            </label>
            <label class="col-span-2 block">
              <span class="ft-label">Prompt 模板</span>
              <select v-model="compareTemplate" class="ft-input mt-1">
                <option value="auto">自动（tokenizer.chat_template 优先）</option>
                <option value="alpaca">训练模板（### Instruction / Response）</option>
              </select>
            </label>
          </div>
        </div>

        <div class="mt-1.5 flex flex-wrap items-center gap-2 text-[10px]">
          <span v-if="compareAdapter.baseModel" class="truncate text-muted">
            adapter 记录的基座：<span class="font-mono">{{ compareAdapter.baseModel }}</span>
          </span>
          <span v-if="compareMismatch" class="flex items-center gap-1 text-warn">
            <AlertTriangle :size="10" /> 当前基座与记录不一致，输出可能无意义
          </span>
        </div>

        <label class="mt-2 block">
          <span class="ft-label">Prompt（多个之间用空行分隔，最多 8 个）</span>
          <textarea
            v-model="comparePrompts"
            rows="3"
            class="ft-input !h-auto min-h-[64px] mt-1 py-1.5 font-mono text-[11px]"
            placeholder="什么是 LoRA？&nbsp;&nbsp;（空一行）&nbsp;&nbsp;QLoRA 与 LoRA 的主要区别是什么？"
          />
        </label>

        <div class="mt-2 flex items-center gap-2">
          <button
            class="ft-btn ft-btn-primary text-2xs"
            :disabled="comparing || (compareJob != null && (compareJob.state === 'QUEUED' || compareJob.state === 'RUNNING'))"
            @click="startCompare"
          >
            {{ comparing ? '提交中…' : '开始对比' }}
          </button>
          <span v-if="compareJob" class="text-[10px]" :class="compareJob.state === 'FAILED' ? 'text-bad' : compareJob.state === 'COMPLETED' ? 'text-ok' : 'text-info'">
            {{ compareJob.stage }} · {{ compareJob.state }}
          </span>
          <span class="text-[10px] text-muted">贪心解码时同一 Prompt 结果可复现</span>
        </div>

        <div v-if="compareJob" class="mt-2 h-1 overflow-hidden rounded bg-secondary">
          <div
            class="h-full transition-[width] duration-500"
            :class="compareJob.state === 'FAILED' ? 'bg-bad' : compareJob.state === 'COMPLETED' ? 'bg-ok' : 'bg-accent'"
            :style="{ width: `${compareJob.state === 'FAILED' ? 100 : compareJob.progress}%` }"
          />
        </div>
        <p v-if="compareJob?.errorMessage" class="mt-1 text-[10px] text-bad">{{ compareJob.errorMessage }}</p>

        <div v-if="compareRows.length" class="mt-3 space-y-3">
          <div v-for="(row, i) in compareRows" :key="i" class="rounded border border-line">
            <div class="border-b border-line bg-elevated px-2 py-1 text-[11px] text-ink">
              <span class="text-muted">#{{ i + 1 }}</span> {{ row.prompt }}
            </div>
            <div class="grid divide-x divide-line md:grid-cols-2">
              <div class="p-2">
                <div class="mb-1 flex items-center justify-between text-[10px] text-muted">
                  <span>基座</span>
                  <span v-if="row.base" class="font-mono">{{ row.base.newTokens }} tok · {{ row.base.tokensPerSecond }} tok/s</span>
                </div>
                <p class="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-ink">{{ row.base?.answer || '（空）' }}</p>
              </div>
              <div class="p-2">
                <div class="mb-1 flex items-center justify-between text-[10px] text-muted">
                  <span class="text-ok">微调后</span>
                  <span v-if="row.adapter" class="font-mono">{{ row.adapter.newTokens }} tok · {{ row.adapter.tokensPerSecond }} tok/s</span>
                </div>
                <p class="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-ink">{{ row.adapter?.answer || '（空）' }}</p>
                <p v-if="row.adapter?.error" class="mt-1 text-[10px] text-bad">{{ row.adapter.error }}</p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Adapter 合并 -->
      <div v-if="mergeAdapter" class="mb-3 rounded-md border border-line bg-surface p-3">
        <div class="mb-2 flex items-center justify-between">
          <div class="flex items-center gap-1.5 text-2xs text-ink">
            <Layers :size="12" />
            将 <span class="font-mono">{{ mergeAdapter.name }}</span> 合并进基座，生成可独立加载的完整模型
          </div>
          <button class="ft-btn ft-btn-ghost text-2xs" @click="mergeAdapter = null; mergeJob = null">关闭</button>
        </div>

        <div class="grid gap-3 sm:grid-cols-[1fr_1fr_120px_auto]">
          <label class="block">
            <span class="ft-label">基座模型</span>
            <select v-model="mergeBaseId" class="ft-input mt-1">
              <option value="" disabled>请选择基座</option>
              <option v-for="b in baseCandidates" :key="b.id" :value="b.id">
                {{ b.name }}（{{ b.paramsCount ? formatParams(b.paramsCount) : '参数量未知' }}）
              </option>
            </select>
          </label>
          <label class="block">
            <span class="ft-label">运行环境</span>
            <select v-model="mergeEnvId" class="ft-input mt-1">
              <option value="" disabled>请选择环境</option>
              <option v-for="e in envStore.items.filter((x) => x.status === 'ready')" :key="e.id" :value="e.id">
                {{ e.name }}（Python {{ e.pythonVersion ?? '?' }}）
              </option>
            </select>
          </label>
          <label class="block">
            <span class="ft-label">输出精度</span>
            <select v-model="mergeDtype" class="ft-input mt-1">
              <option value="bfloat16">bfloat16</option>
              <option value="float16">float16</option>
              <option value="float32">float32（体积翻倍）</option>
            </select>
          </label>
          <div class="flex items-end">
            <button
              class="ft-btn ft-btn-primary w-full text-2xs"
              :disabled="merging || (mergeJob != null && (mergeJob.state === 'QUEUED' || mergeJob.state === 'RUNNING'))"
              @click="startMerge"
            >
              {{ merging ? '提交中…' : '开始合并' }}
            </button>
          </div>
        </div>

        <p v-if="mergeAdapter.baseModel" class="mt-2 truncate text-[10px] text-muted">
          adapter 记录的基座：<span class="font-mono">{{ mergeAdapter.baseModel }}</span>
        </p>

        <div v-if="mergeJob" class="mt-2.5">
          <div class="mb-1 flex items-center justify-between text-[10px]">
            <span :class="mergeJob.state === 'FAILED' ? 'text-bad' : mergeJob.state === 'COMPLETED' ? 'text-ok' : 'text-info'">
              {{ mergeJob.stage }}
              <template v-if="mergeJob.state === 'RUNNING'">· {{ mergeJob.progress }}%</template>
            </span>
            <span class="text-muted">{{ mergeJob.state }}</span>
          </div>
          <div class="h-1 overflow-hidden rounded bg-secondary">
            <div
              class="h-full transition-[width] duration-500"
              :class="mergeJob.state === 'FAILED' ? 'bg-bad' : mergeJob.state === 'COMPLETED' ? 'bg-ok' : 'bg-accent'"
              :style="{ width: `${mergeJob.state === 'FAILED' ? 100 : mergeJob.progress}%` }"
            />
          </div>
          <p v-if="mergeJob.errorMessage" class="mt-1 text-[10px] leading-relaxed text-bad">{{ mergeJob.errorMessage }}</p>
          <p v-else-if="mergeJob.state === 'COMPLETED'" class="mt-1 text-[10px] text-ok">
            已生成并加入模型库，可在下方列表查看（类型为「合并模型」）
          </p>
          <p class="mt-1 truncate text-[10px] text-muted" :title="mergeJob.outputPath">输出：{{ mergeJob.outputPath }}</p>
        </div>
      </div>

      <table v-if="models.items.length" class="ft-table">
        <thead>
          <tr>
            <th>名称</th>
            <th class="w-[112px]">类型</th>
            <th class="w-[168px]">架构</th>
            <th class="w-[92px] text-right">参数量</th>
            <th class="w-[58px]">精度</th>
            <th class="w-[86px]">量化</th>
            <th class="w-[132px] text-right">操作</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="m in models.items" :key="m.id">
            <tr class="cursor-pointer" @click="toggleExpand(m.id)">
              <td>
                <div class="flex items-center gap-1.5">
                  <span class="text-ink">{{ m.name }}</span>
                  <span v-if="m.warnings.length" class="rounded border border-warn/40 px-1 text-[10px] text-warn">
                    {{ m.warnings.length }} 项提示
                  </span>
                </div>
                <p class="mt-0.5 truncate font-mono text-[10px] text-muted" :title="m.path">{{ m.path }}</p>
              </td>
              <td>
                <StatusPill :label="MODEL_KIND_META[m.kind]?.label ?? m.kind" :tone="MODEL_KIND_META[m.kind]?.tone ?? 'neutral'" />
              </td>
              <td class="truncate font-mono text-[11px] text-muted" :title="m.architecture ?? ''">{{ m.architecture ?? '—' }}</td>
              <td class="text-right">
                <span class="font-mono text-[11px] text-ink">{{ formatParams(m.paramsCount) }}</span>
                <p class="whitespace-nowrap text-[10px]" :class="m.paramsSource === 'index' ? 'text-ok' : 'text-muted'">
                  {{
                    m.paramsSource === 'index'
                      ? '索引精确'
                      : m.paramsSource === 'manifest'
                        ? '合并清单'
                        : m.paramsSource === 'config-estimate'
                          ? '配置推算'
                          : '未知'
                  }}
                </p>
              </td>
              <td class="font-mono text-[10px] text-muted">{{ m.dtype ?? '—' }}</td>
              <td class="text-[10px] text-muted">{{ m.quantization ?? '—' }}</td>
              <td class="text-right">
                <div class="flex justify-end gap-1 whitespace-nowrap">
                  <button
                    v-if="m.kind === 'lora_adapter'"
                    class="ft-btn ft-btn-ghost text-2xs"
                    @click.stop="openCompare(m)"
                  >
                    <MessageSquare :size="11" /> 对比
                  </button>
                  <button
                    v-if="m.kind === 'lora_adapter'"
                    class="ft-btn ft-btn-ghost text-2xs"
                    @click.stop="openMerge(m)"
                  >
                    <Layers :size="11" /> 合并
                  </button>
                  <button class="ft-btn ft-btn-ghost text-2xs" :disabled="models.busy" @click.stop="models.reimport(m.id)">
                    重扫描
                  </button>
                  <button class="ft-btn ft-btn-ghost text-2xs text-bad" :disabled="models.busy" @click.stop="doRemove(m.id, m.name)">
                    <Trash2 :size="11" />
                  </button>
                </div>
              </td>
            </tr>
            <tr v-if="expanded === m.id" class="bg-surface">
              <td colspan="7" class="!py-3">
                <div class="grid gap-3 md:grid-cols-2">
                  <div>
                    <div class="ft-label mb-1">结构</div>
                    <div class="grid grid-cols-2 gap-x-3 gap-y-1 text-2xs text-muted">
                      <span>hidden_size</span><span class="font-mono text-ink">{{ m.hiddenSize ?? '—' }}</span>
                      <span>num_layers</span><span class="font-mono text-ink">{{ m.numLayers ?? '—' }}</span>
                      <span>vocab_size</span><span class="font-mono text-ink">{{ m.vocabSize ?? '—' }}</span>
                      <span>intermediate</span><span class="font-mono text-ink">{{ m.intermediateSize ?? '—' }}</span>
                      <span>tokenizer</span><span class="font-mono text-ink">{{ m.tokenizerFiles.length }} 个文件</span>
                      <span>导入时间</span><span class="text-ink">{{ formatTime(m.importedAt) }}</span>
                    </div>
                    <div v-if="m.adapter" class="mt-2 rounded border border-line bg-elevated px-2 py-1.5 text-2xs text-muted">
                      Adapter: r={{ m.adapter.r ?? '—' }} / alpha={{ m.adapter.alpha ?? '—' }} ·
                      目标模块 {{ m.adapter.targetModules.join(', ') || '未指定' }} ·
                      基座 {{ m.adapter.baseModel ?? '未记录' }}
                    </div>
                  </div>
                  <div>
                    <div class="ft-label mb-1">文件（{{ m.files.length }}）</div>
                    <div class="max-h-[120px] overflow-y-auto rounded border border-line bg-elevated">
                      <div
                        v-for="f in m.files.slice(0, 20)"
                        :key="f.name"
                        class="flex items-center justify-between border-b border-line/60 px-2 py-[3px] last:border-0"
                      >
                        <span class="truncate font-mono text-[10px] text-ink" :title="f.name">{{ f.name }}</span>
                        <span class="ml-2 shrink-0 font-mono text-[10px] text-muted">{{ formatBytes(f.sizeBytes) }}</span>
                      </div>
                    </div>
                    <ul v-if="m.warnings.length" class="mt-2 space-y-1">
                      <li v-for="(w, i) in m.warnings" :key="i" class="text-[10px] leading-relaxed text-warn">· {{ w }}</li>
                    </ul>
                    <div class="mt-2 flex flex-wrap items-center gap-2">
                      <button class="ft-btn ft-btn-ghost h-[20px] px-1.5 text-[10px]" :disabled="probing === m.id" @click="probeTrainable(m)">
                        {{ probing === m.id ? '探测中…' : '验证能否训练' }}
                      </button>
                      <span
                        v-if="probeResults[m.id]"
                        class="text-[10px] leading-relaxed"
                        :class="
                          probeResults[m.id]!.probe.supported === true
                            ? 'text-ok'
                            : probeResults[m.id]!.probe.supported === false
                              ? 'text-bad'
                              : 'text-muted'
                        "
                        :title="probeResults[m.id]!.probe.detail ?? ''"
                      >
                        {{ probeResults[m.id]!.summary }}
                      </span>
                    </div>
                  </div>
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>

      <EmptyState
        v-else
        title="还没有导入模型"
        description="填入一个 Hugging Face 格式的本地模型目录（含 config.json 与权重文件），系统会解析架构、参数量、量化方式与 tokenizer 完整性。"
      >
        <template #icon>
          <Boxes :size="16" />
        </template>
      </EmptyState>
    </Panel>
  </div>
</template>
