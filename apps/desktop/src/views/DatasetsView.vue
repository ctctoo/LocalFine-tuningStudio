<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ChevronLeft, ChevronRight, Database, FileSearch, Layers, RefreshCw, Scissors, Upload } from 'lucide-vue-next';
import Panel from '@/components/Panel.vue';
import EmptyState from '@/components/EmptyState.vue';
import StatusPill from '@/components/StatusPill.vue';
import { useDatasetStore } from '@/stores/datasets';
import { useModelStore } from '@/stores/models';
import { useUiStore } from '@/stores/ui';
import { SCHEMA_LABEL, formatCount, formatTime } from '@/utils/format';

const ds = useDatasetStore();
const models = useModelStore();
const ui = useUiStore();

const importPath = ref('');
const previewMode = ref<'table' | 'chat'>('chat');
const pageSize = 20;
const split = reactive({ ratio: 0.1, seed: 42, target: 'auto' as 'auto' | 'alpaca' | 'sharegpt' });
const tokenModelId = ref('');

onMounted(async () => {
  await Promise.all([ds.load(), models.load()]);
  if (ds.items.length > 0 && ds.selectedId) await ds.select(ds.selectedId);
});

const issueTone = (severity: 'error' | 'warn') => (severity === 'error' ? 'bad' : 'warn');
const offset = computed(() => ds.preview?.offset ?? 0);
const canPrev = computed(() => offset.value > 0);
const canNext = computed(() => ds.preview !== null && offset.value + pageSize < ds.preview.total);

async function doImport(): Promise<void> {
  const p = importPath.value.trim();
  if (!p) {
    ui.toast('warn', '请输入数据集文件路径');
    return;
  }
  const report = await ds.importDataset(p);
  if (report) {
    const bad = report.blockingCount;
    if (bad > 0) ui.toast('warn', `已导入，但有 ${bad} 条记录会阻断训练`, '请查看校验问题并清洗后重新校验');
    else ui.toast('ok', '导入完成且校验通过', `${report.profile.totalSamples} 条样本 · ${SCHEMA_LABEL[report.profile.schema] ?? report.profile.schema}`);
    importPath.value = '';
  } else {
    ui.toast('bad', '导入失败', ds.error ?? undefined);
  }
}

async function doSplit(): Promise<void> {
  if (!ds.selected) return;
  const version = await ds.split(ds.selected.id, split.ratio, split.seed, split.target);
  if (version) {
    ui.toast('ok', `已生成 v${version.version}`, `train ${version.trainCount} / val ${version.valCount}`);
  } else {
    ui.toast('bad', '生成失败', ds.error ?? undefined);
  }
}

async function doTokenStats(): Promise<void> {
  if (!ds.selected) return;
  await ds.fetchTokenStats(ds.selected.id, tokenModelId.value || undefined);
  if (ds.tokenStats?.method === 'unavailable') ui.toast('warn', '无法统计 Token', ds.tokenStats.note);
  else if (ds.tokenStats) ui.toast('ok', 'Token 统计完成', `p95 ${ds.tokenStats.percentiles?.p99 ?? '—'}`);
}

async function goPage(delta: number): Promise<void> {
  if (!ds.selected) return;
  const next = Math.max(0, offset.value + delta * pageSize);
  await ds.loadPreview(ds.selected.id, next, pageSize);
}
</script>

<template>
  <div class="mx-auto w-full max-w-[1180px] px-5 py-4">
    <div class="grid grid-cols-1 gap-3 lg:grid-cols-4">
      <!-- 左：导入 + 列表 -->
      <div class="flex flex-col gap-3 lg:col-span-1">
        <Panel title="导入数据集" dense>
          <div class="p-3">
            <input v-model="importPath" class="ft-input font-mono" placeholder="data.jsonl 绝对路径" @keyup.enter="doImport" />
            <button class="ft-btn ft-btn-primary mt-2 w-full text-2xs" :disabled="ds.busy" @click="doImport">
              <Upload :size="12" /> {{ ds.busy ? '处理中…' : '导入并校验' }}
            </button>
            <p class="mt-2 text-[10px] leading-relaxed text-muted">
              支持 .jsonl / .json / .csv；导入即做全量校验，不做抽样。
            </p>
          </div>
        </Panel>

        <Panel title="数据集" :subtitle="`${ds.items.length} 个`" dense>
          <template #actions>
            <button class="ft-btn ft-btn-ghost h-[24px] w-[24px] p-0" title="刷新" @click="ds.load()">
              <RefreshCw :size="11" />
            </button>
          </template>
          <div v-if="ds.items.length" class="max-h-[420px] overflow-y-auto">
            <button
              v-for="d in ds.items"
              :key="d.id"
              class="block w-full border-b border-line/60 px-3 py-2 text-left transition-colors last:border-0 hover:bg-surface"
              :class="ds.selectedId === d.id ? 'bg-surface' : ''"
              @click="ds.select(d.id)"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="truncate text-xs text-ink">{{ d.name }}</span>
                <span class="shrink-0 font-mono text-[10px] text-muted">{{ d.format }}</span>
              </div>
              <div class="mt-0.5 flex items-center gap-1.5 text-[10px] text-muted">
                <span>{{ SCHEMA_LABEL[d.schemaKind] ?? d.schemaKind }}</span>
                <span>·</span>
                <span>{{ formatCount(d.sampleCount) }} 条</span>
              </div>
            </button>
          </div>
          <EmptyState v-else title="还没有数据集" description="导入 JSONL/JSON/CSV 后即可校验与划分。" />
        </Panel>
      </div>

      <!-- 右：详情 -->
      <div class="flex flex-col gap-3 lg:col-span-3">
        <Panel
          v-if="ds.selected"
          :title="ds.selected.name"
          :subtitle="`${ds.selected.format.toUpperCase()} · ${SCHEMA_LABEL[ds.selected.schemaKind] ?? ds.selected.schemaKind} · ${formatCount(ds.selected.sampleCount)} 条`"
        >
          <template #actions>
            <button class="ft-btn text-2xs" :disabled="ds.busy" @click="ds.revalidate(ds.selected.id)">重新校验</button>
          </template>

          <!-- 画像 -->
          <div v-if="ds.profile" class="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div class="rounded border border-line bg-surface px-2.5 py-2">
              <div class="ft-label">样本数</div>
              <div class="mt-0.5 font-mono text-[15px] text-ink">{{ formatCount(ds.profile.totalSamples) }}</div>
              <div class="text-[10px] text-muted">有效 {{ formatCount(ds.profile.validSamples) }}</div>
            </div>
            <div class="rounded border border-line bg-surface px-2.5 py-2">
              <div class="ft-label">字符长度</div>
              <div class="mt-0.5 font-mono text-[15px] text-ink">{{ formatCount(ds.profile.charStats.p50) }}</div>
              <div class="text-[10px] text-muted">p95 {{ formatCount(ds.profile.charStats.p95) }} / max {{ formatCount(ds.profile.charStats.max) }}</div>
            </div>
            <div class="rounded border border-line bg-surface px-2.5 py-2">
              <div class="ft-label">字段</div>
              <div class="mt-0.5 truncate font-mono text-[11px] text-ink" :title="ds.profile.fields.join(', ')">
                {{ ds.profile.fields.slice(0, 3).join(', ') || '—' }}
              </div>
              <div class="text-[10px] text-muted">{{ ds.profile.fields.length }} 个</div>
            </div>
            <div class="rounded border border-line bg-surface px-2.5 py-2">
              <div class="ft-label">阻断问题</div>
              <div class="mt-0.5 font-mono text-[15px]" :class="ds.blockingIssues.length ? 'text-bad' : 'text-ok'">
                {{ ds.blockingIssues.reduce((s, i) => s + i.count, 0) }}
              </div>
              <div class="text-[10px] text-muted">警告 {{ ds.warningIssues.reduce((s, i) => s + i.count, 0) }}</div>
            </div>
          </div>

          <!-- 校验问题 -->
          <div v-if="ds.issues.length" class="mt-3">
            <div class="ft-label mb-1.5">校验结果</div>
            <div class="divide-y divide-line/60 rounded border border-line">
              <div v-for="issue in ds.issues" :key="issue.kind" class="flex items-start justify-between gap-3 px-2.5 py-1.5">
                <div class="flex min-w-0 items-start gap-2">
                  <StatusPill :label="issue.severity === 'error' ? '阻断' : '警告'" :tone="issueTone(issue.severity)" />
                  <div class="min-w-0">
                    <p class="text-2xs text-ink">{{ issue.message }}</p>
                    <p class="mt-0.5 truncate font-mono text-[10px] text-muted">
                      样本索引: {{ issue.samples.join(', ') }}{{ issue.count > issue.samples.length ? ` … (共 ${issue.count})` : '' }}
                    </p>
                  </div>
                </div>
                <span class="shrink-0 font-mono text-[11px] text-muted">{{ issue.count }}</span>
              </div>
            </div>
          </div>
          <div v-else-if="ds.profile" class="mt-3 rounded border border-ok/30 bg-ok/5 px-2.5 py-2 text-2xs text-ok">
            校验未发现问题：字段完整、无重复、无非法角色。
          </div>
        </Panel>

        <!-- 预览 -->
        <Panel v-if="ds.selected" title="数据预览" :subtitle="`offset ${offset} · 每页 ${pageSize}`">
          <template #actions>
            <div class="flex items-center gap-1">
              <button
                class="ft-btn text-2xs"
                :class="previewMode === 'chat' ? 'border-accent/60 text-accent' : ''"
                @click="previewMode = 'chat'"
              >
                对话
              </button>
              <button
                class="ft-btn text-2xs"
                :class="previewMode === 'table' ? 'border-accent/60 text-accent' : ''"
                @click="previewMode = 'table'"
              >
                原始文本
              </button>
            </div>
          </template>

          <div v-if="ds.previewLoading" class="py-6 text-center text-2xs text-muted">读取中…</div>
          <div v-else-if="ds.preview && ds.preview.rows.length" class="space-y-2">
            <div
              v-for="row in ds.preview.rows"
              :key="row.index"
              class="rounded border border-line bg-surface px-2.5 py-2"
            >
              <div class="mb-1 flex items-center gap-2">
                <span class="font-mono text-[10px] text-muted">#{{ row.index }}</span>
                <span v-if="row.truncated" class="text-[10px] text-warn">已截断</span>
              </div>
              <template v-if="previewMode === 'chat' && row.turns">
                <div
                  v-for="(turn, i) in row.turns"
                  :key="i"
                  class="mb-1.5 flex gap-2 last:mb-0"
                >
                  <span
                    class="mt-[1px] h-[16px] shrink-0 rounded px-1 text-[10px] leading-[16px]"
                    :class="
                      turn.role === 'assistant'
                        ? 'bg-ok/15 text-ok'
                        : turn.role === 'system'
                          ? 'bg-warn/15 text-warn'
                          : 'bg-accent/15 text-accent'
                    "
                  >
                    {{ turn.role }}
                  </span>
                  <p class="min-w-0 flex-1 whitespace-pre-wrap break-words text-2xs leading-relaxed text-ink">{{ turn.content }}</p>
                </div>
              </template>
              <pre v-else class="ft-mono whitespace-pre-wrap break-words text-muted">{{ row.text }}</pre>
            </div>
          </div>
          <EmptyState v-else title="没有可预览的数据" description="文件可能为空或全部不可解析。" />

          <div class="mt-2 flex items-center justify-between">
            <span class="text-[10px] text-muted">共 {{ formatCount(ds.preview?.total ?? 0) }} 条</span>
            <div class="flex gap-1">
              <button class="ft-btn text-2xs" :disabled="!canPrev" @click="goPage(-1)">
                <ChevronLeft :size="12" /> 上一页
              </button>
              <button class="ft-btn text-2xs" :disabled="!canNext" @click="goPage(1)">
                下一页 <ChevronRight :size="12" />
              </button>
            </div>
          </div>
        </Panel>

        <!-- 划分 -->
        <Panel v-if="ds.selected" title="划分与版本" subtitle="生成可被训练引擎直接读取的 train/val 文件">
          <div class="grid gap-3 sm:grid-cols-4">
            <label class="block">
              <span class="ft-label">验证集比例</span>
              <select v-model.number="split.ratio" class="ft-input mt-1">
                <option :value="0">不划分</option>
                <option :value="0.05">5%</option>
                <option :value="0.1">10%</option>
                <option :value="0.2">20%</option>
              </select>
            </label>
            <label class="block">
              <span class="ft-label">随机种子</span>
              <input v-model.number="split.seed" type="number" class="ft-input mt-1 font-mono" />
            </label>
            <label class="block">
              <span class="ft-label">输出格式</span>
              <select v-model="split.target" class="ft-input mt-1">
                <option value="auto">自动（保持源结构）</option>
                <option value="sharegpt">ShareGPT</option>
                <option value="alpaca">Alpaca</option>
              </select>
            </label>
            <div class="flex items-end">
              <button class="ft-btn ft-btn-primary w-full text-2xs" :disabled="ds.busy" @click="doSplit">
                <Scissors :size="12" /> {{ ds.busy ? '生成中…' : '生成训练文件' }}
              </button>
            </div>
          </div>

          <div class="mt-3">
            <div class="ft-label mb-1.5">Token 统计（需要目标模型的 tokenizer）</div>
            <div class="flex flex-wrap items-center gap-2">
              <select v-model="tokenModelId" class="ft-input max-w-[280px]">
                <option value="">选择已导入的模型</option>
                <option v-for="m in models.items" :key="m.id" :value="m.id">{{ m.name }}</option>
              </select>
              <button class="ft-btn text-2xs" :disabled="ds.busy" @click="doTokenStats">
                <FileSearch :size="12" /> 统计 Token
              </button>
              <span v-if="ds.tokenStats" class="text-[10px]" :class="ds.tokenStats.method === 'unavailable' ? 'text-warn' : 'text-ok'">
                {{ ds.tokenStats.method === 'unavailable' ? '不可用' : `${ds.tokenStats.method} · 共 ${formatCount(ds.tokenStats.totalTokens)} tokens` }}
              </span>
            </div>
            <div v-if="ds.tokenStats" class="mt-1.5 rounded border border-line bg-surface px-2.5 py-2 text-[10px] leading-relaxed text-muted">
              <p>{{ ds.tokenStats.note }}</p>
              <p v-if="ds.tokenStats.percentiles" class="mt-1 font-mono text-ink">
                p50 {{ ds.tokenStats.percentiles.p50 }} · p90 {{ ds.tokenStats.percentiles.p90 }} · p99
                {{ ds.tokenStats.percentiles.p99 }} · max {{ ds.tokenStats.percentiles.max }}
                <span class="ml-2 text-muted">超长（>{{ ds.tokenStats.limit }}）: {{ ds.tokenStats.overLimitCount ?? 0 }} 条</span>
              </p>
            </div>
          </div>

          <div v-if="ds.versions.length" class="mt-3">
            <div class="ft-label mb-1.5">版本历史</div>
            <table class="ft-table">
              <thead>
                <tr>
                  <th class="w-[54px]">版本</th>
                  <th class="w-[92px]">样本 / 划分</th>
                  <th>产物</th>
                  <th class="w-[112px]">校验和</th>
                  <th class="w-[128px]">创建时间</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="v in ds.versions" :key="v.id">
                  <td class="font-mono text-ink">v{{ v.version }}</td>
                  <td class="font-mono text-[11px] text-muted">{{ v.trainCount }} / {{ v.valCount }}</td>
                  <td class="truncate font-mono text-[10px] text-muted" :title="v.path">{{ v.path }}</td>
                  <td class="font-mono text-[10px] text-muted" :title="v.checksum ?? ''">{{ (v.checksum ?? '').slice(0, 10) }}</td>
                  <td class="text-[10px] text-muted">{{ formatTime(v.createdAt) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="mt-3 flex items-center gap-1.5 text-[10px] text-muted">
            <Layers :size="11" /> 还没有生成过训练文件。
          </p>
        </Panel>

        <Panel v-if="!ds.selected" title="数据集工作室">
          <EmptyState
            title="导入第一个数据集"
            description="导入后会显示结构画像、校验问题、对话预览，并可生成 train/val 文件与版本记录。"
          >
            <template #icon>
              <Database :size="16" />
            </template>
          </EmptyState>
        </Panel>
      </div>
    </div>
  </div>
</template>
