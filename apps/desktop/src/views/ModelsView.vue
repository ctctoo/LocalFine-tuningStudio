<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Boxes, FolderSearch, RefreshCw, Trash2, Upload } from 'lucide-vue-next';
import Panel from '@/components/Panel.vue';
import EmptyState from '@/components/EmptyState.vue';
import StatusPill from '@/components/StatusPill.vue';
import { useModelStore } from '@/stores/models';
import { useUiStore } from '@/stores/ui';
import { MODEL_KIND_META, formatBytes, formatParams, formatTime } from '@/utils/format';

const models = useModelStore();
const ui = useUiStore();
const importPath = ref('');
const importDistro = ref('Ubuntu');
const expanded = ref<string | null>(null);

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

      <table v-if="models.items.length" class="ft-table">
        <thead>
          <tr>
            <th>名称</th>
            <th class="w-[104px]">类型</th>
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
                <p class="text-[10px]" :class="m.paramsSource === 'index' ? 'text-ok' : 'text-muted'">
                  {{ m.paramsSource === 'index' ? '索引精确' : m.paramsSource === 'config-estimate' ? '配置推算' : '未知' }}
                </p>
              </td>
              <td class="font-mono text-[10px] text-muted">{{ m.dtype ?? '—' }}</td>
              <td class="text-[10px] text-muted">{{ m.quantization ?? '—' }}</td>
              <td class="text-right">
                <div class="flex justify-end gap-1 whitespace-nowrap">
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
