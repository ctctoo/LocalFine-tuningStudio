<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import {
  Eraser,
  Loader2,
  MessageSquare,
  Play,
  Power,
  RefreshCw,
  Send,
  Square,
  Terminal,
  TriangleAlert,
} from 'lucide-vue-next';
import type { RunnerParams, RunnerState } from '@ft/protocol';
import Panel from '@/components/Panel.vue';
import EmptyState from '@/components/EmptyState.vue';
import StatusPill from '@/components/StatusPill.vue';
import { useRunnerStore } from '@/stores/runners';
import { useModelStore } from '@/stores/models';
import { useEnvironmentStore } from '@/stores/environments';
import { useUiStore } from '@/stores/ui';
import { relativeTime } from '@/utils/format';

const runners = useRunnerStore();
const models = useModelStore();
const envs = useEnvironmentStore();
const ui = useUiStore();

const mode = ref<'model' | 'adapter'>('model');
const modelId = ref('');
const adapterId = ref('');
const baseId = ref('');
const environmentId = ref('');
const systemPrompt = ref('');
const dtype = ref<'bfloat16' | 'float16' | 'float32'>('bfloat16');

const input = ref('');
const sending = ref(false);
const scroller = ref<HTMLElement | null>(null);
const showPrompt = ref(false);

const fullModels = computed(() => models.items.filter((m) => m.kind !== 'lora_adapter'));
const adapters = computed(() => models.items.filter((m) => m.kind === 'lora_adapter'));
const readyEnvs = computed(() => envs.items.filter((e) => e.status === 'ready'));

const active = computed(() => runners.active);
const canSend = computed(
  () => Boolean(active.value && active.value.state === 'READY' && input.value.trim() && !sending.value),
);
const canLoad = computed(() => {
  if (runners.busy) return false;
  if (mode.value === 'adapter') return Boolean(adapterId.value && baseId.value && environmentId.value);
  return Boolean(modelId.value && environmentId.value);
});

const STATE_META: Record<RunnerState, { label: string; tone: 'ok' | 'warn' | 'bad' | 'neutral' | 'info' }> = {
  LOADING: { label: '加载中', tone: 'info' },
  READY: { label: '就绪', tone: 'ok' },
  BUSY: { label: '生成中', tone: 'info' },
  FAILED: { label: '失败', tone: 'bad' },
  CLOSED: { label: '已卸载', tone: 'neutral' },
};

onMounted(async () => {
  runners.attach();
  await Promise.all([runners.load(), models.load(), envs.load()]);
  modelId.value = fullModels.value[0]?.id ?? '';
  environmentId.value = readyEnvs.value[0]?.id ?? '';
  adapterId.value = adapters.value[0]?.id ?? '';
  syncBaseWithAdapter();
  await scrollToBottom();
});

watch(
  () => [active.value?.messages.length, active.value?.pending, active.value?.id],
  () => void scrollToBottom(),
  { flush: 'post' },
);

function syncBaseWithAdapter(): void {
  const adapter = adapters.value.find((a) => a.id === adapterId.value);
  const hint = (adapter?.adapter?.baseModel ?? '').toLowerCase();
  const matched = fullModels.value.find(
    (m) => hint && (m.path.toLowerCase().includes(hint) || hint.includes(m.name.toLowerCase())),
  );
  baseId.value = matched?.id ?? fullModels.value[0]?.id ?? '';
}

watch(adapterId, syncBaseWithAdapter);

async function load(): Promise<void> {
  try {
    const created = await runners.create({
      modelId: mode.value === 'adapter' ? baseId.value : modelId.value,
      ...(mode.value === 'adapter' ? { adapterModelId: adapterId.value } : {}),
      ...(environmentId.value ? { environmentId: environmentId.value } : {}),
      system: systemPrompt.value,
      dtype: dtype.value,
      params: { maxNewTokens: 256, temperature: 0.7, topP: 0.9, repetitionPenalty: 1.05, maxContext: 4096, template: 'auto' },
    });
    if (created) ui.toast('ok', '开始加载模型', created.modelName);
  } catch (e) {
    ui.toast('bad', '加载失败', (e as Error).message);
  }
}

async function send(): Promise<void> {
  if (!canSend.value) return;
  const content = input.value;
  input.value = '';
  sending.value = true;
  try {
    await runners.send(content);
  } catch (e) {
    input.value = content;
    ui.toast('bad', '发送失败', (e as Error).message);
  } finally {
    sending.value = false;
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void send();
  }
}

async function stop(): Promise<void> {
  await runners.stop();
  ui.toast('ok', '已请求中断生成');
}

async function reset(): Promise<void> {
  await runners.reset();
  ui.toast('ok', '上下文已清空', '模型仍驻留显存，可直接继续提问');
}

async function unload(): Promise<void> {
  await runners.close();
  ui.toast('ok', '已卸载模型', '显存已释放，会话历史仍可查看');
}

async function applyParams(): Promise<void> {
  const target = active.value;
  if (!target || target.state !== 'READY') return;
  await runners.update({ params: target.params });
}

/** 参数改动即时生效：输入框失焦时提交，避免每敲一个数字都发请求。 */
function patchNumber(key: keyof RunnerParams, event: Event): void {
  const value = Number((event.target as HTMLInputElement).value);
  const target = active.value;
  if (!target || !Number.isFinite(value)) return;
  (target.params as unknown as Record<string, number>)[key] = value;
  void applyParams();
}

/** 换模板只影响后续生成的渲染方式，历史消息不动。 */
function patchTemplate(event: Event): void {
  const value = (event.target as HTMLSelectElement).value as RunnerParams['template'];
  const target = active.value;
  if (!target) return;
  target.params.template = value;
  void applyParams();
}

async function scrollToBottom(): Promise<void> {  await nextTick();
  const el = scroller.value;
  if (el) el.scrollTop = el.scrollHeight;
}

function messageMeta(m: { newTokens: number | null; tokensPerSecond: number | null; elapsedSeconds: number | null; template: string | null }): string {
  const bits: string[] = [];
  if (m.newTokens !== null) bits.push(`${m.newTokens} tok`);
  if (m.tokensPerSecond !== null) bits.push(`${m.tokensPerSecond} tok/s`);
  if (m.elapsedSeconds !== null) bits.push(`${m.elapsedSeconds}s`);
  if (m.template) bits.push(m.template);
  return bits.join(' · ');
}
</script>

<template>
  <div class="flex h-full min-h-0">
    <!-- 左栏：加载配置 + 会话 -->
    <div class="flex w-[350px] shrink-0 flex-col gap-3 overflow-y-auto border-r border-line p-3">
      <Panel title="加载模型" subtitle="进程常驻，加载一次可连续对话">
        <div class="flex flex-col gap-2">
          <div class="flex gap-1.5">
            <button
              class="ft-btn flex-1 text-2xs"
              :class="mode === 'model' ? 'border-accent/70 bg-accent/10 text-accent' : 'ft-btn-ghost'"
              @click="mode = 'model'"
            >
              完整模型
            </button>
            <button
              class="ft-btn flex-1 text-2xs"
              :class="mode === 'adapter' ? 'border-accent/70 bg-accent/10 text-accent' : 'ft-btn-ghost'"
              @click="mode = 'adapter'"
            >
              基座 + Adapter
            </button>
          </div>

          <template v-if="mode === 'model'">
            <label class="ft-label">模型</label>
            <select v-model="modelId" class="ft-input">
              <option v-for="m in fullModels" :key="m.id" :value="m.id">{{ m.name }}</option>
              <option v-if="!fullModels.length" value="" disabled>模型库为空，先导入模型</option>
            </select>
            <p class="text-[10px] text-muted">基座 / 已合并 / 量化模型都可用于对话。</p>
          </template>

          <template v-else>
            <label class="ft-label">LoRA Adapter</label>
            <select v-model="adapterId" class="ft-input">
              <option v-for="m in adapters" :key="m.id" :value="m.id">{{ m.name }}</option>
              <option v-if="!adapters.length" value="" disabled>没有 adapter，先训练或导入</option>
            </select>
            <label class="ft-label">基座（adapter 依托的完整模型）</label>
            <select v-model="baseId" class="ft-input">
              <option v-for="m in fullModels" :key="m.id" :value="m.id">{{ m.name }}</option>
            </select>
            <p class="text-[10px] text-muted">按 adapter 记录自动匹配基座，可手动改。</p>
          </template>

          <label class="ft-label">运行环境</label>
          <select v-model="environmentId" class="ft-input">
            <option v-for="e in readyEnvs" :key="e.id" :value="e.id">{{ e.name }} · {{ e.pythonVersion ?? '—' }}</option>
            <option v-if="!readyEnvs.length" value="" disabled>没有 ready 的环境</option>
          </select>

          <label class="ft-label">系统提示词（可留空）</label>
          <textarea
            v-model="systemPrompt"
            rows="2"
            class="ft-input resize-none"
            placeholder="例如：你是一个简洁的中文助手。"
          />

          <div>
            <label class="ft-label">权重精度</label>
            <select v-model="dtype" class="ft-input">
              <option value="bfloat16">bfloat16（推荐）</option>
              <option value="float16">float16</option>
              <option value="float32">float32（慢，仅小模型）</option>
            </select>
          </div>

          <button class="ft-btn ft-btn-primary text-2xs" :disabled="!canLoad" @click="load">
            <Play v-if="!runners.busy" :size="12" />
            <Loader2 v-else :size="12" class="animate-spin" />
            {{ runners.busy ? '提交中…' : '加载到显存' }}
          </button>
          <p v-if="runners.loadingAny" class="text-[10px] text-info">正在加载模型，7B 级别通常需要 30–90 秒。</p>
          <p v-else class="text-[10px] text-muted">此表单用于新建会话；已加载会话的参数在右侧调整。</p>
          <p v-if="!readyEnvs.length" class="text-[10px] text-warn">先在「环境」页准备一个 ready 的环境。</p>
        </div>
      </Panel>

      <Panel title="会话" :subtitle="`${runners.items.length} 个`" dense>
        <template #actions>
          <button class="ft-btn ft-btn-ghost h-[24px] w-[24px] p-0" title="刷新" @click="runners.load()">
            <RefreshCw :size="11" />
          </button>
        </template>
        <div v-if="runners.items.length" class="max-h-[320px] overflow-y-auto">
          <button
            v-for="r in runners.items"
            :key="r.id"
            class="block w-full border-b border-line/60 px-3 py-2 text-left last:border-0 hover:bg-surface"
            :class="runners.activeId === r.id ? 'bg-surface' : ''"
            @click="runners.activeId = r.id"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="truncate text-[11px] font-medium text-ink">
                {{ r.modelName }}<span v-if="r.adapterName" class="text-muted"> + {{ r.adapterName }}</span>
              </span>
              <StatusPill :label="STATE_META[r.state].label" :tone="STATE_META[r.state].tone" />
            </div>
            <div class="mt-0.5 flex items-center justify-between text-[10px] text-muted">
              <span class="truncate">{{ r.messages.length }} 条消息 · {{ r.device ?? '—' }}</span>
              <span>{{ relativeTime(r.createdAt) }}</span>
            </div>
          </button>
        </div>
        <EmptyState v-else title="还没有会话" description="选好模型与环境后点「加载到显存」。">
          <template #icon>
            <MessageSquare :size="16" />
          </template>
        </EmptyState>
      </Panel>
    </div>

    <!-- 右栏：对话 -->
    <div class="flex min-w-0 flex-1 flex-col">
      <template v-if="active">
        <header class="flex h-[42px] shrink-0 items-center gap-2 border-b border-line bg-elevated/30 px-4">
          <span class="truncate text-xs font-semibold text-ink">{{ active.modelName }}</span>
          <span v-if="active.adapterName" class="shrink-0 rounded border border-accent/40 bg-accent/10 px-1.5 text-[10px] text-accent">
            {{ active.adapterName }}
          </span>
          <StatusPill :label="STATE_META[active.state].label" :tone="STATE_META[active.state].tone" :detail="active.errorMessage ?? undefined" />
          <span v-if="active.device" class="font-mono text-[10px] text-muted">{{ active.device }} · {{ active.dtype }}</span>
          <span v-if="active.templateUsed" class="rounded border border-line px-1.5 text-[10px] text-muted" title="实际使用的对话模板">
            {{ active.templateUsed }}
          </span>
          <span class="ml-auto font-mono text-[10px] text-muted">ctx {{ active.params.maxContext }}</span>

          <div class="flex shrink-0 items-center gap-1">
            <button
              v-if="active.state === 'BUSY'"
              class="ft-btn text-2xs text-bad"
              title="中断当前生成（模型仍驻留）"
              @click="stop"
            >
              <Square :size="11" /> 停止
            </button>
            <button
              class="ft-btn ft-btn-ghost text-2xs"
              :disabled="active.state === 'BUSY' || active.messages.length === 0"
              title="清空上下文"
              @click="reset"
            >
              <Eraser :size="11" /> 清空
            </button>
            <button
              class="ft-btn ft-btn-ghost text-2xs"
              :disabled="active.state === 'CLOSED'"
              title="卸载模型、释放显存"
              @click="unload"
            >
              <Power :size="11" /> 卸载
            </button>
          </div>
        </header>

        <p v-if="active.errorCode" class="mx-4 mt-2 flex items-start gap-1.5 rounded border border-bad/35 bg-bad/5 px-2 py-1.5 text-2xs text-bad">
          <TriangleAlert :size="12" class="mt-[1px] shrink-0" />
          {{ active.errorCode }} · {{ active.errorMessage }}
        </p>

        <div ref="scroller" class="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <div v-if="!active.messages.length && !active.pending" class="flex h-full items-center justify-center">
            <div class="max-w-[380px] text-center">
              <div class="mb-2 flex justify-center text-muted"><MessageSquare :size="22" /></div>
              <p class="text-xs text-ink">
                {{ active.state === 'LOADING' ? '模型正在加载…' : active.state === 'READY' ? '可以开始提问了' : '会话已结束' }}
              </p>
              <p class="mt-1 text-2xs text-muted">
                <template v-if="active.state === 'LOADING'">首次加载要读几 GB 权重，慢是正常的。</template>
                <template v-else-if="active.state === 'READY'">回答逐 token 流式输出，可随时中断；多轮对话会带上完整历史。</template>
                <template v-else>左栏重新加载模型即可继续。</template>
              </p>
            </div>
          </div>

          <div v-for="m in active.messages" :key="m.id" class="mb-3 flex" :class="m.role === 'user' ? 'justify-end' : 'justify-start'">
            <div
              class="max-w-[76%] rounded-lg px-3 py-2 text-xs leading-relaxed"
              :class="[
                m.role === 'user'
                  ? 'border border-accent/25 bg-accent/15 text-ink'
                  : 'border border-line bg-elevated/60 text-ink',
                m.error ? 'border-bad/40' : '',
              ]"
            >
              <pre class="whitespace-pre-wrap break-words font-sans">{{ m.content || '（空回答）' }}</pre>
              <p v-if="m.error" class="mt-1 text-[10px] text-bad">{{ m.error }}</p>
              <div v-if="m.role === 'assistant'" class="mt-1 flex items-center gap-2 text-[10px] text-muted">
                <span class="font-mono">{{ messageMeta(m) }}</span>
                <span v-if="m.stopped" class="text-warn">已中断</span>
              </div>
            </div>
          </div>

          <div v-if="active.pending" class="mb-3 flex justify-start">
            <div class="max-w-[76%] rounded-lg border border-line bg-elevated/60 px-3 py-2 text-xs leading-relaxed text-ink">
              <pre class="whitespace-pre-wrap break-words font-sans">{{ active.pending }}</pre>
              <span class="ml-0.5 inline-block h-3 w-[2px] animate-pulse bg-accent align-text-bottom" />
            </div>
          </div>

          <div v-if="active.state === 'BUSY' && !active.pending" class="mb-3 flex items-center gap-2 text-2xs text-muted">
            <Loader2 :size="12" class="animate-spin" /> 正在生成…
          </div>
        </div>

        <div class="shrink-0 border-t border-line p-3">
          <div v-if="active.warnings.length" class="mb-2 flex flex-wrap gap-2">
            <span v-for="w in active.warnings" :key="w" class="rounded border border-warn/35 bg-warn/5 px-1.5 py-0.5 text-[10px] text-warn">
              {{ w }}
            </span>
          </div>

          <div class="flex items-end gap-2">
            <textarea
              v-model="input"
              rows="2"
              class="ft-input min-h-[52px] flex-1 resize-none"
              :disabled="active.state !== 'READY'"
              :placeholder="
                active.state === 'READY'
                  ? '输入问题，Enter 发送，Shift+Enter 换行'
                  : active.state === 'BUSY'
                    ? '生成中，可点「停止」中断'
                    : active.state === 'LOADING'
                      ? '模型加载中…'
                      : '会话已卸载，左栏重新加载'
              "
              @keydown="onKeydown"
            />
            <button class="ft-btn ft-btn-primary h-[52px] w-[74px] flex-col gap-0.5 text-2xs" :disabled="!canSend" @click="send">
              <Send :size="13" />
              发送
            </button>
          </div>

          <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-muted">
            <label class="flex items-center gap-1">
              <span class="whitespace-nowrap">max new</span>
              <input
                :value="active.params.maxNewTokens"
                type="number"
                min="1"
                max="4096"
                class="ft-input h-[20px] w-[62px] px-1 py-0 text-[10px]"
                :disabled="active.state !== 'READY'"
                @change="patchNumber('maxNewTokens', $event)"
              />
            </label>
            <label class="flex items-center gap-1">
              <span class="whitespace-nowrap">temp</span>
              <input
                :value="active.params.temperature"
                type="number"
                min="0"
                max="2"
                step="0.1"
                class="ft-input h-[20px] w-[54px] px-1 py-0 text-[10px]"
                :disabled="active.state !== 'READY'"
                @change="patchNumber('temperature', $event)"
              />
            </label>
            <label class="flex items-center gap-1">
              <span class="whitespace-nowrap">top_p</span>
              <input
                :value="active.params.topP"
                type="number"
                min="0.05"
                max="1"
                step="0.05"
                class="ft-input h-[20px] w-[54px] px-1 py-0 text-[10px]"
                :disabled="active.state !== 'READY'"
                @change="patchNumber('topP', $event)"
              />
            </label>
            <label class="flex items-center gap-1">
              <span class="whitespace-nowrap">重复惩罚</span>
              <input
                :value="active.params.repetitionPenalty"
                type="number"
                min="0.5"
                max="2"
                step="0.05"
                class="ft-input h-[20px] w-[54px] px-1 py-0 text-[10px]"
                :disabled="active.state !== 'READY'"
                @change="patchNumber('repetitionPenalty', $event)"
              />
            </label>
            <label class="flex items-center gap-1" title="模板错配是「回答跑偏/复读」最常见的原因：auto 有 chat 模板就用它">
              <span class="whitespace-nowrap">模板</span>
              <select
                :value="active.params.template"
                class="ft-input h-[20px] w-[64px] px-1 py-0 text-[10px]"
                :disabled="active.state !== 'READY'"
                @change="patchTemplate"
              >
                <option value="auto">auto</option>
                <option value="chat">chat</option>
                <option value="alpaca">alpaca</option>
              </select>
            </label>
            <button class="ml-auto flex items-center gap-1 hover:text-ink" @click="showPrompt = !showPrompt">
              <Terminal :size="11" /> 实际 prompt
            </button>
          </div>

          <pre
            v-if="showPrompt"
            class="mt-2 max-h-[140px] overflow-auto whitespace-pre-wrap rounded border border-line bg-surface p-2 ft-mono text-muted"
            >{{ active.lastPrompt || '（还没有发起过生成）' }}</pre
          >
        </div>
      </template>

      <div v-else class="flex h-full items-center justify-center p-6">
        <EmptyState title="选择或新建一个会话" description="运行模型会在独立进程里常驻加载权重，对话不必反复加载。">
          <template #icon>
            <Play :size="16" />
          </template>
        </EmptyState>
      </div>
    </div>
  </div>
</template>
