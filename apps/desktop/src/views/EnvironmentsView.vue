<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { AlertTriangle, CheckCircle2, Link2, Play, Plus, RefreshCw, Square, Trash2, XCircle } from 'lucide-vue-next';
import type { CapabilityId, EnvironmentDTO, RuntimeDTO } from '@ft/protocol';
import { CAPABILITY_LABELS } from '@ft/protocol';
import Panel from '@/components/Panel.vue';
import StatusPill from '@/components/StatusPill.vue';
import EmptyState from '@/components/EmptyState.vue';
import { useSystemStore } from '@/stores/system';
import { useEnvironmentStore } from '@/stores/environments';
import { useUiStore } from '@/stores/ui';
import { relativeTime, formatTime } from '@/utils/format';
import { api } from '@/api/client';
import type { RuntimeProbeDTO } from '@ft/protocol';

const system = useSystemStore();
const envStore = useEnvironmentStore();
const ui = useUiStore();

const selectedRuntimeId = ref<string>('');
const showCreate = ref(false);
const showAttach = ref(false);
const attachPath = ref('/home/chan/pytorch');
const attachDistro = ref('Ubuntu');
const form = reactive({
  name: 'train-default',
  pythonVersion: '',
  manager: 'uv' as 'uv' | 'venv',
  packages: ['torch', 'transformers', 'peft', 'accelerate'] as string[],
});
const workerBusy = ref(false);
const runtimeProbe = ref<RuntimeProbeDTO | null>(null);
const probeLoading = ref(false);

async function loadRuntimeProbe(id: string): Promise<void> {
  if (!id) {
    runtimeProbe.value = null;
    return;
  }
  probeLoading.value = true;
  try {
    const data = await api<{ runtimeProbe: RuntimeProbeDTO }>(`/api/runtimes/${encodeURIComponent(id)}/probe`);
    runtimeProbe.value = data.runtimeProbe;
  } catch {
    runtimeProbe.value = null;
  } finally {
    probeLoading.value = false;
  }
}

watch(selectedRuntimeId, (id) => void loadRuntimeProbe(id), { immediate: false });

onMounted(async () => {
  if (!system.report) await system.loadReport();
  await envStore.load();
  if (!selectedRuntimeId.value) {
    // 默认选 WSL：真实训练主路径
    const preferred =
      system.availableRuntimes.find((r) => r.kind === 'wsl') ?? system.availableRuntimes[0];
    selectedRuntimeId.value = preferred?.id ?? '';
  }
  await system.loadWorkerStatus();
});

const runtimes = computed<RuntimeDTO[]>(() => system.runtimes);
const selectedRuntime = computed(() => runtimes.value.find((r) => r.id === selectedRuntimeId.value) ?? null
);
const runtimeEnvs = computed(() => envStore.items.filter((e) => e.runtimeId === selectedRuntimeId.value));
const pythons = computed(() => (system.report?.pythons.value ?? []).filter((p) => !p.isVenv));
const isWsl = computed(() => selectedRuntime.value?.kind === 'wsl');
const uvInstalled = computed(() => system.report?.uv.status === 'installed');

const capTone = (level: 'yes' | 'conditional' | 'no') => (level === 'yes' ? 'ok' : level === 'conditional' ? 'warn' : 'bad');

function togglePkg(pkg: string): void {
  const idx = form.packages.indexOf(pkg);
  if (idx >= 0) form.packages.splice(idx, 1);
  else form.packages.push(pkg);
}

async function createEnv(): Promise<void> {
  if (!selectedRuntime.value) return;
  if (!selectedRuntime.value.available) {
    ui.toast('bad', '该运行环境不可用', selectedRuntime.value.detail);
    return;
  }
  const created = await envStore.create({
    runtimeId: selectedRuntime.value.id,
    name: form.name.trim(),
    ...(form.pythonVersion ? { pythonVersion: form.pythonVersion } : {}),
    ...(form.packages.length ? { packages: form.packages } : {}),
  });
  if (created) {
    ui.toast('ok', `环境已创建: ${created.name}`, `Python ${created.pythonVersion ?? '?'} · ${created.manager}`);
    showCreate.value = false;
  } else {
    ui.toast('bad', '环境创建失败', envStore.error ?? undefined);
  }
}

async function attachEnv(): Promise<void> {
  const p = attachPath.value.trim();
  if (!p) {
    ui.toast('warn', '请输入已有环境的路径');
    return;
  }
  const isWslPath = p.startsWith('/');
  const created = await envStore.attach({
    path: p,
    ...(isWslPath && attachDistro.value.trim() ? { distro: attachDistro.value.trim() } : {}),
    ...(!isWslPath && selectedRuntimeId.value ? { runtimeId: selectedRuntimeId.value } : {}),
  });
  if (created) {
    ui.toast('ok', `已接入 ${created.name}`, `Python ${created.pythonVersion ?? '?'} · ${created.manager}`);
    showAttach.value = false;
  } else {
    ui.toast('bad', '接入失败', envStore.error ?? undefined);
  }
}

async function verify(env: EnvironmentDTO): Promise<void> {
  const res = await envStore.verifyEnv(env.id);
  if (!res) {
    ui.toast('bad', '完整性检查失败', envStore.error ?? undefined);
    return;
  }
  if (res.healthy) ui.toast('ok', '环境检查通过', `Python ${res.pythonVersion ?? '?'}`);
  else ui.toast('warn', '环境存在问题', res.checks.filter((c) => c.status !== 'ok').map((c) => `${c.name}: ${c.status}`).join(', '));
}

async function installDeps(env: EnvironmentDTO): Promise<void> {
  const ok = await envStore.install(env.id, ['torch', 'transformers', 'peft', 'accelerate']);
  if (ok) ui.toast('ok', '依赖安装完成', env.name);
  else ui.toast('bad', '依赖安装失败', envStore.error ?? undefined);
}

async function removeEnv(env: EnvironmentDTO): Promise<void> {
  if (!window.confirm(`删除环境 ${env.name} 并移除其目录？该操作不可撤销。`)) return;
  const ok = await envStore.remove(env.id);
  if (ok) ui.toast('ok', '环境已删除', env.name);
  else ui.toast('bad', '删除失败', envStore.error ?? undefined);
}

async function startWorker(): Promise<void> {
  workerBusy.value = true;
  try {
    const readyEnv = envStore.items.find((e) => e.status === 'ready');
    const pythonPath = await system.startWorker(readyEnv?.id);
    ui.toast('ok', 'Worker 已启动并完成握手', pythonPath);
  } catch (e) {
    ui.toast('bad', 'Worker 启动失败', (e as Error).message);
  } finally {
    workerBusy.value = false;
  }
}

async function pingWorker(): Promise<void> {
  workerBusy.value = true;
  try {
    const ok = await system.pingWorker();
    ui.toast(ok ? 'ok' : 'warn', ok ? 'Worker 心跳正常' : 'Worker 未回应');
  } catch (e) {
    ui.toast('bad', '心跳失败', (e as Error).message);
  } finally {
    workerBusy.value = false;
  }
}

async function stopWorker(): Promise<void> {
  workerBusy.value = true;
  try {
    await system.stopWorker();
    ui.toast('ok', 'Worker 已停止');
  } finally {
    workerBusy.value = false;
  }
}

function depSummary(env: EnvironmentDTO): { ok: number; total: number; missing: string[] } {
  const entries = Object.entries(env.deps);
  const ok = entries.filter(([, v]) => Boolean(v)).length;
  return { ok, total: entries.length, missing: entries.filter(([, v]) => !v).map(([k]) => k) };
}

const statusMeta = (status: EnvironmentDTO['status']) => {
  switch (status) {
    case 'ready':
      return { label: '就绪', tone: 'ok' as const };
    case 'creating':
      return { label: '创建中', tone: 'info' as const };
    case 'installing':
      return { label: '安装依赖', tone: 'info' as const };
    case 'broken':
      return { label: '异常', tone: 'bad' as const };
  }
};
</script>

<template>
  <div class="mx-auto w-full max-w-[1180px] px-5 py-4">
    <!-- 运行时选择 -->
    <div class="mb-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      <button
        v-for="rt in runtimes"
        :key="rt.id"
        class="ft-panel ft-panel-hover px-3 py-2.5 text-left"
        :class="selectedRuntimeId === rt.id ? 'border-accent/60 ring-1 ring-accent/25' : ''"
        @click="selectedRuntimeId = rt.id"
      >
        <div class="flex items-center justify-between">
          <span class="flex items-center gap-1.5 text-xs font-medium text-ink">
            <span class="status-dot" :class="rt.available ? 'bg-ok' : 'bg-bad'" />
            {{ rt.label }}
          </span>
          <span class="text-2xs text-muted">{{ rt.kind === 'wsl' ? 'WSL2' : '原生' }}</span>
        </div>
        <p class="mt-1 line-clamp-2 text-2xs leading-relaxed text-muted">{{ rt.detail ?? '环境可用' }}</p>
      </button>
    </div>

    <!-- 能力矩阵 -->
    <Panel
      v-if="selectedRuntime"
      class="mb-3"
      :title="`能力矩阵 · ${selectedRuntime.label}`"
      subtitle="不支持的参数在配置界面会被禁用并说明原因"
    >
      <table class="ft-table">
        <thead>
          <tr>
            <th>能力</th>
            <th class="w-[90px]">状态</th>
            <th>说明 / 证据</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="cap in selectedRuntime.capabilityMatrix?.capabilities ?? []" :key="cap.id">
            <td class="text-ink">{{ CAPABILITY_LABELS[cap.id as CapabilityId] ?? cap.id }}</td>
            <td>
              <StatusPill
                :label="cap.level === 'yes' ? '支持' : cap.level === 'conditional' ? '有条件' : '不支持'"
                :tone="capTone(cap.level)"
              />
            </td>
            <td class="text-muted">{{ cap.reason ?? cap.evidence ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
    </Panel>

    <!-- 环境列表 -->
    <Panel class="mb-3" title="Python 环境" :subtitle="`${runtimeEnvs.length} 个环境 · 所属 ${selectedRuntime?.label ?? '—'}`">
      <template #actions>
        <button class="ft-btn text-2xs" @click="showAttach = !showAttach; showCreate = false">
          <Link2 :size="12" /> 接入已有环境
        </button>
        <button class="ft-btn text-2xs" :disabled="!selectedRuntime?.available" @click="showCreate = !showCreate; showAttach = false">
          <Plus :size="12" /> 新建环境
        </button>
        <button class="ft-btn ft-btn-ghost h-[26px] w-[26px] p-0" title="刷新" @click="envStore.load()">
          <RefreshCw :size="12" />
        </button>
      </template>

      <!-- 接入已有环境 -->
      <div v-if="showAttach" class="mb-3 rounded-md border border-line bg-surface p-3">
        <div class="grid gap-3 sm:grid-cols-[1fr_140px_auto]">
          <label class="block">
            <span class="ft-label">已有环境路径</span>
            <input v-model="attachPath" class="ft-input mt-1 font-mono" placeholder="/home/chan/pytorch 或 D://envs//train" />
          </label>
          <label class="block">
            <span class="ft-label">WSL 发行版</span>
            <input v-model="attachDistro" class="ft-input mt-1 font-mono" placeholder="Ubuntu" />
          </label>
          <div class="flex items-end">
            <button class="ft-btn ft-btn-primary w-full text-2xs" :disabled="envStore.creating" @click="attachEnv">
              {{ envStore.creating ? '接入中…' : '接入' }}
            </button>
          </div>
        </div>
        <p class="mt-2 text-2xs leading-relaxed text-muted">
          只登记不复制：识别 <span class="font-mono">.venv</span> / <span class="font-mono">pyvenv.cfg</span> 与 site-packages。
          无法执行解释器时用文件系统静态检查读取版本，并明确标注"未执行"。
        </p>
      </div>

      <!-- 创建表单 -->
      <div v-if="showCreate" class="mb-3 rounded-md border border-line bg-surface p-3">
        <div class="grid gap-3 sm:grid-cols-3">
          <label class="block">
            <span class="ft-label">环境名</span>
            <input v-model="form.name" class="ft-input mt-1" placeholder="train-default" />
          </label>
          <label class="block">
            <span class="ft-label">Python 版本</span>
            <select v-model="form.pythonVersion" class="ft-input mt-1">
              <option value="">自动选择（推荐）</option>
              <option v-for="p in pythons" :key="p.path" :value="p.majorMinor">{{ p.version }} · {{ p.path }}</option>
            </select>
          </label>
          <label class="block">
            <span class="ft-label">包管理器</span>
            <select v-model="form.manager" class="ft-input mt-1">
              <option value="uv" :disabled="!uvInstalled">uv{{ uvInstalled ? '' : '（未安装，不可用）' }}</option>
              <option value="venv">venv + pip（内置）</option>
            </select>
          </label>
        </div>

        <div class="mt-3">
          <span class="ft-label">预装依赖</span>
          <div class="mt-1.5 flex flex-wrap gap-1.5">
            <button
              v-for="pkg in ['torch', 'transformers', 'peft', 'accelerate', 'bitsandbytes', 'datasets']"
              :key="pkg"
              class="ft-btn text-2xs"
              :class="form.packages.includes(pkg) ? 'border-accent/60 text-accent' : ''"
              @click="togglePkg(pkg)"
            >
              {{ form.packages.includes(pkg) ? '✓ ' : '' }}{{ pkg }}
            </button>
          </div>
          <p class="mt-2 text-2xs leading-relaxed text-muted">
            torch 为 CUDA 版 wheel 时体积约 2.5 GB，下载耗时较长；可先创建空环境，稍后按需安装。
          </p>
        </div>

        <div class="mt-3 flex items-center gap-2">
          <button class="ft-btn ft-btn-primary" :disabled="envStore.creating" @click="createEnv">
            {{ envStore.creating ? '创建中…' : '创建环境' }}
          </button>
          <button class="ft-btn" @click="showCreate = false">取消</button>
          <span v-if="isWsl" class="text-2xs text-warn">WSL 环境将创建在发行版文件系统内</span>
        </div>
      </div>

      <table v-if="runtimeEnvs.length" class="ft-table">
        <thead>
          <tr>
            <th>名称</th>
            <th class="w-[80px]">状态</th>
            <th class="w-[110px]">Python</th>
            <th class="w-[70px]">管理器</th>
            <th>路径</th>
            <th class="w-[132px]">依赖</th>
            <th class="w-[176px] text-right">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="env in runtimeEnvs" :key="env.id">
            <td class="font-medium text-ink">{{ env.name }}</td>
            <td>
              <StatusPill :label="statusMeta(env.status).label" :tone="statusMeta(env.status).tone" />
            </td>
            <td class="font-mono text-[11px] text-muted">{{ env.pythonVersion ?? '—' }}</td>
            <td class="text-muted">{{ env.manager }}</td>
            <td class="max-w-[220px] truncate font-mono text-[10px] text-muted" :title="env.hostPath ?? env.rootPath">
              {{ env.hostPath ?? env.rootPath }}
            </td>
            <td class="w-[132px]">
              <div class="flex items-center gap-1.5 text-2xs">
                <span class="font-mono" :class="depSummary(env).ok === depSummary(env).total ? 'text-ok' : 'text-warn'">
                  {{ depSummary(env).ok }}/{{ depSummary(env).total }}
                </span>
                <span class="text-muted">就绪</span>
              </div>
              <p
                v-if="depSummary(env).missing.length"
                class="mt-0.5 truncate text-[10px] text-muted"
                :title="depSummary(env).missing.join(', ')"
              >
                缺 {{ depSummary(env).missing.join(', ') }}
              </p>
              <p v-if="envStore.progress[env.id]" class="mt-0.5 truncate text-[10px] text-info">
                {{ envStore.progress[env.id]?.detail }}
              </p>
            </td>
            <td class="text-right">
              <div class="flex justify-end gap-1 whitespace-nowrap">
                <button class="ft-btn ft-btn-ghost text-2xs" :disabled="envStore.busyId === env.id" @click="verify(env)">
                  检查
                </button>
                <button class="ft-btn ft-btn-ghost text-2xs" :disabled="envStore.busyId === env.id" @click="installDeps(env)">
                  装依赖
                </button>
                <button class="ft-btn ft-btn-ghost text-2xs text-bad" :disabled="envStore.busyId === env.id" @click="removeEnv(env)">
                  <Trash2 :size="11" />
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>

      <EmptyState
        v-else
        title="该运行环境下还没有 Python 环境"
        description="创建独立环境可以避免不同项目之间的依赖冲突。创建时会真实执行 uv venv 或 python -m venv，并校验解释器可执行。"
      >
        <template #action>
          <button class="ft-btn ft-btn-primary text-2xs" @click="showCreate = true">
            <Plus :size="12" /> 新建环境
          </button>
        </template>
      </EmptyState>
    </Panel>

    <!-- 检查结果 -->
    <Panel v-if="Object.keys(envStore.verify).length" class="mb-3" title="最近一次完整性检查">
      <div v-for="(res, envId) in envStore.verify" :key="envId" class="mb-3 last:mb-0">
        <div class="mb-1.5 flex items-center justify-between">
          <div class="flex items-center gap-2">
            <component :is="res.healthy ? CheckCircle2 : XCircle" :size="13" :class="res.healthy ? 'text-ok' : 'text-bad'" />
            <span class="text-xs font-medium text-ink">{{ envId }}</span>
            <span class="font-mono text-[10px] text-muted">{{ res.pythonPath }}</span>
          </div>
          <span class="text-2xs text-muted">{{ formatTime(res.checkedAt) }}</span>
        </div>
        <table class="ft-table">
          <tbody>
            <tr v-for="c in res.checks" :key="c.name">
              <td class="w-[120px] font-mono text-[11px] text-ink">{{ c.name }}</td>
              <td class="w-[70px]">
                <StatusPill
                  :label="c.status === 'ok' ? '正常' : c.status === 'missing' ? '缺失' : c.status === 'broken' ? '损坏' : '跳过'"
                  :tone="c.status === 'ok' ? 'ok' : c.status === 'missing' ? 'warn' : c.status === 'broken' ? 'bad' : 'neutral'"
                />
              </td>
              <td class="text-muted">{{ c.detail ?? '' }}</td>
              <td class="w-[120px] font-mono text-[10px] text-muted">{{ c.version ?? '' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </Panel>

    <!-- 运行时内部探测 -->
    <Panel
      v-if="selectedRuntime"
      class="mb-3"
      :title="`运行时内部探测 · ${selectedRuntime.label}`"
      subtitle="命令在运行环境内部执行；WSL 不复用宿主探测结果"
    >
      <template #actions>
        <button class="ft-btn ft-btn-ghost text-2xs" :disabled="probeLoading" @click="loadRuntimeProbe(selectedRuntimeId)">
          <RefreshCw :size="11" :class="probeLoading ? 'animate-spin' : ''" /> 重新探测
        </button>
      </template>

      <!-- 探测本身失败：字段为空不代表"没有"，必须显式说明 -->
      <div
        v-if="runtimeProbe && runtimeProbe.status === 'failed'"
        class="rounded border border-bad/35 bg-bad/5 px-3 py-2.5"
      >
        <p class="text-2xs font-medium text-bad">探测未能执行</p>
        <p class="mt-1 break-all text-[10px] leading-relaxed text-muted">
          {{ runtimeProbe.failureReason ?? '运行时内命令执行失败' }}
        </p>
        <p class="mt-1 text-[10px] leading-relaxed text-muted">
          下方"未找到/未安装"是探测失败的结果，<span class="text-ink">不代表发行版内真的没有</span>。
          已接入环境的版本来自文件系统静态检查，可先在环境表查看。
        </p>
      </div>

      <div v-if="runtimeProbe && runtimeProbe.status === 'ok'" class="space-y-2">
        <div class="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div class="rounded border border-line bg-surface px-2.5 py-2">
            <div class="ft-label">Python</div>
            <div class="mt-0.5 font-mono text-[12px] text-ink">
              {{ runtimeProbe.pythons[0]?.version ?? '未找到' }}
            </div>
            <div class="truncate text-[10px] text-muted" :title="runtimeProbe.pythons[0]?.path ?? ''">
              {{ runtimeProbe.pythons.length }} 个解释器
            </div>
          </div>
          <div class="rounded border border-line bg-surface px-2.5 py-2">
            <div class="ft-label">uv / pip</div>
            <div class="mt-0.5 flex items-center gap-1.5 font-mono text-[12px] text-ink">
              <span :class="runtimeProbe.uv.status === 'installed' ? 'text-ok' : 'text-muted'">
                uv {{ runtimeProbe.uv.version ?? '—' }}
              </span>
              <span class="text-muted">/</span>
              <span :class="runtimeProbe.pip.status === 'installed' ? 'text-ok' : 'text-muted'">
                pip {{ runtimeProbe.pip.version ?? '—' }}
              </span>
            </div>
            <div class="truncate text-[10px] text-muted">{{ runtimeProbe.uv.detail ?? '环境创建将优先用 uv' }}</div>
          </div>
          <div class="rounded border border-line bg-surface px-2.5 py-2">
            <div class="ft-label">torch / CUDA</div>
            <div class="mt-0.5 font-mono text-[12px]" :class="runtimeProbe.torch.cudaAvailable ? 'text-ok' : 'text-muted'">
              {{ runtimeProbe.torch.version ?? '未安装' }}{{ runtimeProbe.torch.cudaAvailable ? ` / cu${runtimeProbe.torch.cudaVersion ?? '?'}` : '' }}
            </div>
            <div class="text-[10px]" :class="runtimeProbe.torch.cudaAvailable ? 'text-ok' : 'text-warn'">
              {{ runtimeProbe.torch.cudaAvailable ? 'CUDA 可用' : (runtimeProbe.torch.detail ?? 'CUDA 不可用') }}
            </div>
          </div>
          <div class="rounded border border-line bg-surface px-2.5 py-2">
            <div class="ft-label">训练引擎</div>
            <div class="mt-0.5 font-mono text-[12px] text-ink">
              {{ runtimeProbe.engines[0]?.version ?? '未安装' }}
            </div>
            <div class="text-[10px] text-muted">llama-factory</div>
          </div>
        </div>

        <div class="grid gap-2 sm:grid-cols-2">
          <div class="rounded border border-line bg-surface px-2.5 py-1.5">
            <div class="ft-label">环境根目录（runtime 视角）</div>
            <div class="mt-0.5 break-all font-mono text-[10px] text-ink">
              {{ runtimeProbe.home ? runtimeProbe.home + '/.finetune-studio/environments' : '无法解析 $HOME，将回退到数据目录映射路径' }}
            </div>
          </div>
          <div class="rounded border border-line bg-surface px-2.5 py-1.5">
            <div class="ft-label">GPU（runtime 内可见）</div>
            <div class="mt-0.5 font-mono text-[10px] text-ink">
              {{ runtimeProbe.gpu ? `${runtimeProbe.gpu.name} · ${runtimeProbe.gpu.memoryTotalMiB} MiB` : '不可见' }}
            </div>
          </div>
        </div>

        <ul v-if="runtimeProbe.warnings.length" class="space-y-1">
          <li v-for="(w, i) in runtimeProbe.warnings" :key="i" class="flex items-start gap-1.5 text-2xs leading-relaxed text-warn">
            <AlertTriangle :size="11" class="mt-[2px] shrink-0" /> {{ w }}
          </li>
        </ul>
        <p class="text-[10px] text-muted">探测时间: {{ formatTime(runtimeProbe.probedAt) }}</p>
      </div>
      <p v-else-if="!runtimeProbe" class="py-3 text-center text-2xs text-muted">
        {{ probeLoading ? '正在进入运行环境探测…' : '暂无探测结果（该运行时不可用或尚未完成系统探测）' }}
      </p>
    </Panel>

    <!-- Worker 链路 -->
    <Panel title="Python Worker 通信链路" subtitle="Phase 1 验收项：真实拉起进程 + JSONL 握手 + 心跳">
      <div class="flex flex-wrap items-center gap-2">
        <button class="ft-btn ft-btn-primary text-2xs" :disabled="workerBusy" @click="startWorker">
          <Play :size="12" /> 启动 Worker
        </button>
        <button class="ft-btn text-2xs" :disabled="workerBusy || system.worker?.state !== 'ready'" @click="pingWorker">
          Ping
        </button>
        <button class="ft-btn text-2xs" :disabled="workerBusy || !system.worker || system.worker.state === 'stopped'" @click="stopWorker">
          <Square :size="11" /> 停止
        </button>
        <div class="ml-2 flex items-center gap-2 text-2xs text-muted">
          <span class="status-dot" :class="system.worker?.state === 'ready' ? 'bg-ok' : 'bg-muted'" />
          状态: {{ system.worker?.state ?? 'unknown' }}
          <span v-if="system.worker?.pid" class="font-mono">pid {{ system.worker.pid }}</span>
        </div>
      </div>
      <p class="mt-2 flex items-start gap-1.5 text-2xs leading-relaxed text-muted">
        <AlertTriangle :size="12" class="mt-[1px] shrink-0 text-warn" />
        Worker 使用当前探测到的非虚拟环境解释器；若指定的环境解释器不存在会直接报错，不会回退到猜测路径。
      </p>
      <p v-if="system.worker" class="mt-1 text-[10px] text-muted">最近事件: {{ relativeTime(system.lastEventAt) }}</p>
    </Panel>
  </div>
</template>
