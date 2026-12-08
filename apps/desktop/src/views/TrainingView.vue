<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { AlertTriangle, Info, Lock, Sparkles } from 'lucide-vue-next';
import { capabilityOf } from '@ft/protocol';
import Panel from '@/components/Panel.vue';
import StatusPill from '@/components/StatusPill.vue';
import { useSystemStore } from '@/stores/system';
import { useModelStore } from '@/stores/models';
import { useDatasetStore } from '@/stores/datasets';
import { useEnvironmentStore } from '@/stores/environments';
import { RouterLink, useRouter } from 'vue-router';
import { api } from '@/api/client';
import { useUiStore } from '@/stores/ui';
import { PRESETS, estimateVram, riskOf, type Method } from '@/utils/vram';
import { formatBytes } from '@/utils/format';

const system = useSystemStore();
const models = useModelStore();
const datasets = useDatasetStore();

const envStore = useEnvironmentStore();
const router = useRouter();
const ui = useUiStore();
const selectedModelId = ref('');
const selectedDatasetId = ref('');
const selectedEnvId = ref('');
const submitting = ref(false);
const datasetVersionCount = ref<number | null>(null);
const datasetChecking = ref(false);
let versionSeq = 0;

/** 训练需要 dataset_versions 里的 train_path；导入 ≠ 可用，必须先生成训练文件。 */
async function loadDatasetVersions(id: string): Promise<void> {
  if (!id) {
    datasetVersionCount.value = null;
    return;
  }
  const seq = ++versionSeq;
  datasetChecking.value = true;
  try {
    const data = await api<{ versions: unknown[] }>(`/api/datasets/${encodeURIComponent(id)}/versions`);
    if (seq === versionSeq) datasetVersionCount.value = data.versions.length;
  } catch {
    if (seq === versionSeq) datasetVersionCount.value = null;
  } finally {
    if (seq === versionSeq) datasetChecking.value = false;
  }
}

watch(selectedDatasetId, (id) => void loadDatasetVersions(id), { immediate: true });

/** 只有在确认"零版本"时才阻断，未探测完成不误伤 */
const datasetBlocked = computed(() => datasetVersionCount.value === 0);

const installingBnb = ref(false);

/** 缺依赖不该让用户去敲命令：直接用环境安装能力装上，然后重新探测刷新能力矩阵。 */
async function installBitsandbytes(): Promise<void> {
  if (!selectedEnvId.value) {
    ui.toast('warn', '请先选择运行环境');
    return;
  }
  installingBnb.value = true;
  try {
    const ok = await envStore.install(selectedEnvId.value, ['bitsandbytes']);
    if (ok) {
      ui.toast('ok', 'bitsandbytes 已安装', '正在重新探测运行时…');
      await system.refreshProbe('all');
      ui.toast('ok', '探测完成', '若 CUDA 与内核匹配，QLoRA 应已可用');
    } else {
      ui.toast('bad', '安装失败', envStore.error ?? undefined);
    }
  } finally {
    installingBnb.value = false;
  }
}

async function createAndStart(): Promise<void> {
  if (!selectedEnvId.value || !selectedModelId.value || !selectedDatasetId.value) {
    ui.toast('warn', '请先选择运行环境、模型与数据集');
    return;
  }
  if (datasetBlocked.value) {
    ui.toast('warn', '该数据集还没有训练文件', '请先到数据集页执行「生成训练文件」');
    return;
  }
  submitting.value = true;
  try {
    const created = await api<{ task: { id: string } }>('/api/tasks', {
      method: 'POST',
      json: {
        environmentId: selectedEnvId.value,
        modelId: selectedModelId.value,
        datasetId: selectedDatasetId.value,
        method: method.value,
        preset: preset.value,
        base: {
          epochs: cfg.epochs,
          batchSize: cfg.batchSize,
          gradAccum: cfg.gradAccum,
          learningRate: cfg.learningRate,
          maxSeqLen: cfg.maxSeqLen,
          warmupRatio: cfg.warmupRatio,
          weightDecay: cfg.weightDecay,
          scheduler: 'cosine',
          seed: 42,
          loggingSteps: 1,
          saveSteps: 10,
          evalSteps: 5,
          saveTotalLimit: 2,
          dtype: 'bfloat16',
          gradCheckpoint: gradCheckpoint.value,
        },
        lora: { rank: cfg.rank, alpha: cfg.alpha, dropout: cfg.dropout, targetModules: ['q_proj', 'k_proj', 'v_proj', 'o_proj'] },
        ...(method.value === 'qlora'
          ? {
              quant: {
                quantType: quant.quantType,
                doubleQuant: quant.doubleQuant,
                computeDtype: quant.computeDtype,
              },
            }
          : {}),
      },
    });
    await api(`/api/tasks/${created.task.id}/start`, { method: 'POST' });
    ui.toast('ok', '训练已启动', created.task.id);
    await router.push('/tasks');
  } catch (e) {
    ui.toast('bad', '启动训练失败', (e as Error).message);
  } finally {
    submitting.value = false;
  }
}

const method = ref<Method>('qlora');
const preset = ref<'low_vram' | 'balanced' | 'perf' | 'custom'>('balanced');
const modelParams = ref(8);
const gradCheckpoint = ref(true);

const cfg = reactive({ ...PRESETS.balanced });
const quant = reactive({
  quantType: 'nf4' as 'nf4' | 'fp4',
  doubleQuant: true,
  computeDtype: 'bfloat16' as 'bfloat16' | 'float16' | 'float32',
});

onMounted(async () => {
  if (!system.report) await system.loadReport();
  await Promise.all([models.load(), datasets.load(), envStore.load()]);
  const readyEnv = envStore.items.find((e) => e.status === 'ready');
  if (readyEnv) selectedEnvId.value = readyEnv.id;
  const usable = models.bases[0];
  if (usable) {
    selectedModelId.value = usable.id;
    if (usable.paramsCount) {
      const b = usable.paramsCount / 1e9;
      // 小于 0.1B 的模型保留两位小数即可，用于估算意义有限
      modelParams.value = b >= 0.1 ? Math.round(b * 100) / 100 : 0.1;
    }
  }
  if (datasets.items[0]) selectedDatasetId.value = datasets.items[0].id;
});

const presetSizes = [1.5, 3, 7, 8, 13, 32];

const usableModels = computed(() => models.items.filter((m) => m.kind === 'base' || m.kind === 'quantized' || m.kind === 'merged'));
const selectedModel = computed(() => models.items.find((m) => m.id === selectedModelId.value) ?? null);
const selectedDataset = computed(() => datasets.items.find((d) => d.id === selectedDatasetId.value) ?? null);

function applyPreset(key: 'low_vram' | 'balanced' | 'perf'): void {
  preset.value = key;
  Object.assign(cfg, PRESETS[key]);
}

const runtime = computed(() => system.runtimes.find((r) => r.available && r.kind === 'windows-native') ?? system.runtimes.find((r) => r.available) ?? null);
const bnbCap = computed(() => capabilityOf(runtime.value?.capabilityMatrix ?? null, 'bitsandbytes_4bit'));

/** 包级能力以"所选训练环境"为准：runtime 级探测用的是发行版默认解释器，不等于 venv。 */
const bnbReady = computed(() => {
  const env = envStore.items.find((e) => e.id === selectedEnvId.value);
  if (env && Object.prototype.hasOwnProperty.call(env.deps, 'bitsandbytes')) {
    return Boolean(env.deps['bitsandbytes']);
  }
  return bnbCap.value?.level === 'yes';
});

const bnbReason = computed(() => {
  const env = envStore.items.find((e) => e.id === selectedEnvId.value);
  if (env && !Boolean(env.deps['bitsandbytes'])) {
    return `环境 ${env.name} 内未检测到 bitsandbytes`;
  }
  return bnbCap.value?.reason ?? 'bitsandbytes 未就绪';
});

const estimate = computed(() =>
  estimateVram({
    paramsB: modelParams.value,
    method: method.value,
    seqLen: cfg.maxSeqLen,
    batchSize: cfg.batchSize,
    gradAccum: cfg.gradAccum,
    gradCheckpoint: gradCheckpoint.value,
  }),
);

const gpuTotal = computed(() => system.gpu?.memoryTotalMiB ?? null);
const risk = computed(() => riskOf(estimate.value.totalGB, gpuTotal.value));
const riskTone = computed(() => (risk.value.level === 'ok' ? 'ok' : risk.value.level === 'tight' ? 'warn' : risk.value.level === 'over' ? 'bad' : 'neutral'));
const riskLabel = computed(
  () => ({ ok: '余量充足', tight: '临界', over: '预计不足', unknown: '无法评估' })[risk.value.level],
);

const effectiveBatch = computed(() => cfg.batchSize * cfg.gradAccum);
const qloraBlocked = computed(() => method.value === 'qlora' && !bnbReady.value);
</script>

<template>
  <div class="mx-auto w-full max-w-[1180px] px-5 py-4">
    <div class="grid grid-cols-1 gap-3 lg:grid-cols-3">
      <!-- 左：配置 -->
      <div class="flex flex-col gap-3 lg:col-span-2">
        <Panel title="训练方式" subtitle="参数按引擎与模型架构能力动态开放；不支持的项会被禁用">
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="m in (['lora', 'qlora'] as Method[])"
              :key="m"
              class="ft-btn px-3 text-xs"
              :class="method === m ? 'border-accent/70 bg-accent/10 text-accent' : ''"
              @click="method = m"
            >
              {{ m === 'lora' ? 'LoRA' : 'QLoRA (4bit)' }}
            </button>
            <button class="ft-btn px-3 text-xs opacity-50" disabled title="Phase 5 规划">Full FT</button>
          </div>

          <div class="mt-3 grid gap-3 sm:grid-cols-2">
            <label class="block">
              <span class="ft-label">基础模型</span>
              <select v-model="selectedModelId" class="ft-input mt-1">
                <option value="" disabled>请先导入模型</option>
                <option v-for="m in usableModels" :key="m.id" :value="m.id">
                  {{ m.name }}（{{ m.architecture ?? m.kind }}）
                </option>
              </select>
              <span v-if="selectedModel" class="mt-0.5 block truncate font-mono text-[10px] text-muted">
                {{ selectedModel.paramsCount ? (selectedModel.paramsCount / 1e9).toFixed(2) + 'B' : '参数量未知' }} ·
                {{ selectedModel.quantization ?? selectedModel.dtype ?? '精度未知' }}
              </span>
            </label>
            <label class="block">
              <span class="ft-label">训练数据集</span>
              <select v-model="selectedDatasetId" class="ft-input mt-1">
                <option value="" disabled>请先导入数据集</option>
                <option v-for="d in datasets.items" :key="d.id" :value="d.id">
                  {{ d.name }}（{{ d.sampleCount }} 条）
                </option>
              </select>
              <span v-if="datasetChecking" class="mt-0.5 block text-[10px] text-muted">正在检查训练文件…</span>
              <RouterLink
                v-else-if="datasetBlocked"
                to="/datasets"
                class="mt-0.5 flex items-center gap-1 text-[10px] text-warn hover:underline"
              >
                <AlertTriangle :size="10" /> 还没有训练文件，去数据集页生成
              </RouterLink>
              <span v-else-if="datasetVersionCount" class="mt-0.5 block text-[10px] text-ok">
                已有 {{ datasetVersionCount }} 个版本，训练使用最新版本
              </span>
              <span v-else class="mt-0.5 block text-[10px] text-muted">训练使用该数据集最新生成的版本文件</span>
            </label>
            <label class="block">
              <span class="ft-label">运行环境</span>
              <select v-model="selectedEnvId" class="ft-input mt-1">
                <option value="" disabled>请先在环境页准备环境</option>
                <option v-for="e in envStore.items.filter((x) => x.status === 'ready')" :key="e.id" :value="e.id">
                  {{ e.name }}（Python {{ e.pythonVersion ?? '?' }} · {{ e.manager }}）
                </option>
              </select>
            </label>
            <label class="block">
              <span class="ft-label">模型规模（用于估算）</span>
              <select v-model.number="modelParams" class="ft-input mt-1">
                <option v-if="!presetSizes.includes(modelParams)" :value="modelParams">
                  ~{{ modelParams }}B（当前模型）
                </option>
                <option :value="1.5">~1.5B</option>
                <option :value="3">~3B</option>
                <option :value="7">~7B</option>
                <option :value="8">~8B</option>
                <option :value="13">~13B</option>
                <option :value="32">~32B</option>
              </select>
            </label>
          </div>

          <div v-if="qloraBlocked" class="mt-3 rounded-md border border-warn/40 bg-warn/5 px-2.5 py-2">
            <p class="text-2xs leading-relaxed text-warn">
              QLoRA 当前不可用：{{ bnbReason }}。
            </p>
            <div class="mt-1.5 flex items-center gap-2">
              <button
                class="ft-btn text-2xs"
                :disabled="installingBnb || !selectedEnvId"
                @click="installBitsandbytes"
              >
                {{ installingBnb ? '安装中…' : '安装 bitsandbytes' }}
              </button>
              <span class="text-[10px] text-muted">安装到所选环境，完成后自动重新探测</span>
            </div>
          </div>
        </Panel>

        <Panel title="参数预设">
          <template #actions>
            <Sparkles :size="12" class="text-muted" />
          </template>
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="p in [
                { key: 'low_vram', label: '低显存' },
                { key: 'balanced', label: '均衡' },
                { key: 'perf', label: '性能优先' },
              ]"
              :key="p.key"
              class="ft-btn text-2xs"
              :class="preset === p.key ? 'border-accent/60 text-accent' : ''"
              @click="applyPreset(p.key as 'low_vram' | 'balanced' | 'perf')"
            >
              {{ p.label }}
            </button>
            <span class="ml-1 self-center text-[10px] text-muted">预设仅为推荐初值，不保证可运行</span>
          </div>

          <div class="mt-3 grid gap-3 sm:grid-cols-3">
            <label v-for="f in [
              { key: 'epochs', label: 'Epochs', min: 1, max: 20, step: 1 },
              { key: 'batchSize', label: 'Batch Size', min: 1, max: 32, step: 1 },
              { key: 'gradAccum', label: '梯度累积', min: 1, max: 128, step: 1 },
              { key: 'learningRate', label: 'Learning Rate', min: 0.000001, max: 0.01, step: 0.00001 },
              { key: 'maxSeqLen', label: '最大序列长度', min: 128, max: 16384, step: 128 },
              { key: 'warmupRatio', label: 'Warmup Ratio', min: 0, max: 0.5, step: 0.01 },
              { key: 'weightDecay', label: 'Weight Decay', min: 0, max: 0.3, step: 0.001 },
              { key: 'rank', label: 'LoRA Rank', min: 1, max: 256, step: 1 },
              { key: 'alpha', label: 'LoRA Alpha', min: 1, max: 512, step: 1 },
            ]"
              :key="f.key"
              class="block"
            >
              <span class="ft-label">{{ f.label }}</span>
              <input
                v-model.number="(cfg as Record<string, number>)[f.key]"
                type="number"
                :min="f.min"
                :max="f.max"
                :step="f.step"
                class="ft-input mt-1 font-mono"
              />
            </label>
          </div>

          <div class="mt-3 flex items-center gap-4">
            <label class="flex items-center gap-1.5 text-2xs text-muted">
              <input v-model="gradCheckpoint" type="checkbox" class="h-3 w-3 accent-current" />
              gradient checkpointing
            </label>
            <span class="text-2xs text-muted">等效 batch = {{ effectiveBatch }}</span>
          </div>
        </Panel>

        <Panel v-if="method === 'qlora'" title="量化参数">
          <div class="grid gap-3 sm:grid-cols-3">
            <label class="block">
              <span class="ft-label">量化类型</span>
              <select v-model="quant.quantType" class="ft-input mt-1">
                <option value="nf4">NF4</option>
                <option value="fp4">FP4</option>
              </select>
            </label>
            <label class="block">
              <span class="ft-label">计算精度</span>
              <select v-model="quant.computeDtype" class="ft-input mt-1">
                <option value="bfloat16">bfloat16</option>
                <option value="float16">float16</option>
                <option value="float32">float32</option>
              </select>
            </label>
            <label class="flex items-end gap-1.5 pb-1.5 text-2xs text-muted">
              <input v-model="quant.doubleQuant" type="checkbox" class="h-3 w-3" />
              Double Quantization
            </label>
          </div>
        </Panel>
      </div>

      <!-- 右：资源估算 -->
      <div class="flex flex-col gap-3">
        <Panel title="显存估算" subtitle="近似值，实际以运行为准">
          <div class="mb-2 flex items-baseline justify-between">
            <span class="font-mono text-[22px] font-semibold leading-none text-ink">{{ estimate.totalGB.toFixed(1) }} GB</span>
            <StatusPill :label="riskLabel" :tone="riskTone" />
          </div>
          <div class="mb-2 h-1.5 overflow-hidden rounded-full bg-surface">
            <div
              class="h-full rounded-full transition-all"
              :class="risk.level === 'ok' ? 'bg-ok' : risk.level === 'tight' ? 'bg-warn' : 'bg-bad'"
              :style="{ width: `${Math.min(100, Math.max(3, risk.ratio * 100))}%` }"
            />
          </div>
          <div class="mb-2 flex justify-between font-mono text-[10px] text-muted">
            <span>{{ gpuTotal ? `${gpuTotal} MiB 可用` : 'GPU 未知' }}</span>
            <span>占用比 {{ gpuTotal ? `${Math.round(risk.ratio * 100)}%` : '—' }}</span>
          </div>

          <table class="ft-table">
            <tbody>
              <tr>
                <td class="text-muted">模型权重</td>
                <td class="text-right font-mono">{{ estimate.weightsGB.toFixed(2) }} GB</td>
              </tr>
              <tr>
                <td class="text-muted">激活值</td>
                <td class="text-right font-mono">{{ estimate.activationsGB.toFixed(2) }} GB</td>
              </tr>
              <tr>
                <td class="text-muted">优化器状态</td>
                <td class="text-right font-mono">{{ estimate.stateGB.toFixed(2) }} GB</td>
              </tr>
              <tr>
                <td class="text-muted">运行时开销</td>
                <td class="text-right font-mono">{{ estimate.overheadGB.toFixed(2) }} GB</td>
              </tr>
            </tbody>
          </table>

          <p class="mt-2 text-2xs leading-relaxed text-muted">{{ risk.advice }}</p>
          <ul class="mt-2 space-y-1">
            <li v-for="(a, i) in estimate.assumptions" :key="i" class="flex items-start gap-1 text-[10px] leading-relaxed text-muted">
              <Info :size="10" class="mt-[2px] shrink-0" />
              {{ a }}
            </li>
          </ul>
        </Panel>

        <Panel title="预检查">
          <ul class="space-y-2">
            <li class="flex items-center justify-between">
              <span class="text-2xs text-muted">运行环境</span>
              <StatusPill :label="runtime?.available ? '可用' : '不可用'" :tone="runtime?.available ? 'ok' : 'bad'" />
            </li>
            <li class="flex items-center justify-between">
              <span class="text-2xs text-muted">CUDA 训练</span>
              <StatusPill
                :label="system.report?.cuda.value?.torchCudaAvailable ? '就绪' : '待安装 torch'"
                :tone="system.report?.cuda.value?.torchCudaAvailable ? 'ok' : 'warn'"
              />
            </li>
            <li class="flex items-center justify-between">
              <span class="text-2xs text-muted">4bit 量化</span>
              <StatusPill
                :label="bnbCap?.level === 'yes' ? '支持' : bnbCap?.level === 'conditional' ? '有条件' : '不支持'"
                :tone="bnbCap?.level === 'yes' ? 'ok' : bnbCap?.level === 'conditional' ? 'warn' : 'bad'"
              />
            </li>
            <li class="flex items-center justify-between">
              <span class="text-2xs text-muted">模型 / 数据集</span>
              <StatusPill
                :label="selectedModel && selectedDataset ? '已就绪' : '待导入'"
                :tone="selectedModel && selectedDataset ? 'ok' : 'warn'"
              />
            </li>
          </ul>

          <div class="mt-3 rounded-md border border-line bg-surface px-2.5 py-2">
            <p class="flex items-start gap-1.5 text-2xs leading-relaxed text-muted">
              <Lock :size="12" class="mt-[1px] shrink-0" />
              引擎为 transformers + PEFT（LoRA），在所选环境内真实执行；QLoRA 需环境内有 bitsandbytes。
            </p>
          </div>

          <button
            class="ft-btn ft-btn-primary mt-3 w-full"
            :disabled="submitting || datasetBlocked || qloraBlocked"
            :title="
              datasetBlocked
                ? '该数据集还没有训练文件，请先在数据集页生成'
                : qloraBlocked
                  ? 'QLoRA 缺少 bitsandbytes，请先安装或改用 LoRA'
                  : ''
            "
            @click="createAndStart"
          >
            {{ submitting ? '启动中…' : '创建并启动训练' }}
          </button>
          <p class="mt-1.5 text-center text-[10px] text-muted">磁盘剩余 {{ system.report?.disks.value?.[0] ? formatBytes(system.report.disks.value[0].freeBytes) : '—' }}</p>
        </Panel>
      </div>
    </div>
  </div>
</template>
