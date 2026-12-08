<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { Boxes, FolderSearch, Layers, RefreshCw, Trash2, Upload } from 'lucide-vue-next';
import Panel from '@/components/Panel.vue';
import EmptyState from '@/components/EmptyState.vue';
import StatusPill from '@/components/StatusPill.vue';
import { useModelStore } from '@/stores/models';
import { useUiStore } from '@/stores/ui';
import { useEnvironmentStore } from '@/stores/environments';
import { api } from '@/api/client';
import { MODEL_KIND_META, formatBytes, formatParams, formatTime } from '@/utils/format';

const models = useModelStore();
const ui = useUiStore();
const importPath = ref('');
const importDistro = ref('Ubuntu');
const expanded = ref<string | null>(null);
const envStore = useEnvironmentStore();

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
                  {{ m.paramsSource === 'index' ? '索引精确' : m.paramsSource === 'config-estimate' ? '配置推算' : '未知' }}
                </p>
              </td>
              <td class="font-mono text-[10px] text-muted">{{ m.dtype ?? '—' }}</td>
              <td class="text-[10px] text-muted">{{ m.quantization ?? '—' }}</td>
              <td class="text-right">
                <div class="flex justify-end gap-1 whitespace-nowrap">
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
