<script setup lang="ts">
import { computed } from 'vue';
import { FolderCog, Moon, RefreshCw, Sun } from 'lucide-vue-next';
import Panel from '@/components/Panel.vue';
import StatusPill from '@/components/StatusPill.vue';
import { useSystemStore } from '@/stores/system';
import { useUiStore } from '@/stores/ui';
import { formatBytes, formatTime } from '@/utils/format';

const system = useSystemStore();
const ui = useUiStore();

const dirs = computed(() => {
  const base = system.coreInfo?.dataDir ?? '—';
  return [
    { label: '数据目录', value: base },
    { label: '元数据库', value: `${base}\\data\\metadata.db` },
    { label: 'Python 环境', value: `${base}\\environments` },
    { label: '模型', value: `${base}\\models` },
    { label: '数据集', value: `${base}\\datasets` },
    { label: '训练日志', value: `${base}\\logs` },
    { label: '导出产物', value: `${base}\\exports` },
    { label: 'Worker 目录', value: system.coreInfo?.workerDir ?? '—' },
  ];
});

const envRows = computed(() => {
  const r = system.report;
  if (!r) return [];
  const uvMissing = r.uv.status !== 'installed';
  return [
    {
      label: 'uv 包管理器',
      status: uvMissing ? '缺失' : `v${r.uv.version}`,
      tone: uvMissing ? ('warn' as const) : ('ok' as const),
      note: uvMissing ? '环境创建将降级为 python -m venv（功能等价，速度较慢）' : '环境创建优先使用 uv',
    },
    {
      label: 'WSL 2',
      status: r.wsl.available.status === 'installed' ? '可用' : '不可用',
      tone: r.wsl.available.status === 'installed' ? ('ok' as const) : ('bad' as const),
      note: r.wsl.available.detail ?? '',
    },
    {
      label: 'Python 解释器',
      status: `${r.pythons.value?.length ?? 0} 个`,
      tone: (r.pythons.value?.length ?? 0) > 0 ? ('ok' as const) : ('bad' as const),
      note: (r.pythons.value ?? []).map((p) => p.version).join(' / '),
    },
  ];
});
</script>

<template>
  <div class="mx-auto w-full max-w-[1180px] px-5 py-4">
    <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
      <Panel title="目录" subtitle="数据库只存元数据，权重与日志留在文件系统">
        <table class="ft-table">
          <tbody>
            <tr v-for="d in dirs" :key="d.label">
              <td class="w-[96px] text-muted">{{ d.label }}</td>
              <td class="break-all font-mono text-[10.5px] text-ink">{{ d.value }}</td>
            </tr>
          </tbody>
        </table>
        <p class="mt-2 text-[10px] leading-relaxed text-muted">
          可通过环境变量 <span class="font-mono">FT_DATA_DIR</span> 覆盖根目录（便携模式 / 测试隔离）。
        </p>
      </Panel>

      <Panel title="Core 状态">
        <table class="ft-table">
          <tbody>
            <tr>
              <td class="w-[96px] text-muted">连接</td>
              <td>
                <StatusPill :label="system.connected ? 'WebSocket 已连接' : '断开'" :tone="system.connected ? 'ok' : 'bad'" />
              </td>
            </tr>
            <tr>
              <td class="text-muted">Core 版本</td>
              <td class="font-mono text-[11px]">{{ system.coreInfo?.coreVersion ?? '—' }}</td>
            </tr>
            <tr>
              <td class="text-muted">Schema</td>
              <td class="font-mono text-[11px]">v{{ system.coreInfo?.schemaVersion ?? '?' }}</td>
            </tr>
            <tr>
              <td class="text-muted">监听端口</td>
              <td class="font-mono text-[11px]">127.0.0.1:{{ system.coreInfo?.port ?? '—' }}</td>
            </tr>
            <tr>
              <td class="text-muted">最近探测</td>
              <td class="text-2xs">{{ formatTime(system.report?.generatedAt) }}</td>
            </tr>
            <tr>
              <td class="text-muted">磁盘</td>
              <td class="text-2xs text-muted">
                <span v-for="d in system.report?.disks.value ?? []" :key="d.mount" class="mr-2 font-mono">
                  {{ d.mount }} {{ formatBytes(d.freeBytes) }} 可用
                </span>
              </td>
            </tr>
          </tbody>
        </table>
        <div class="mt-3 flex gap-1.5">
          <button class="ft-btn text-2xs" :disabled="system.refreshing" @click="system.refreshProbe('all')">
            <RefreshCw :size="12" :class="system.refreshing ? 'animate-spin' : ''" /> 重新探测
          </button>
          <button class="ft-btn text-2xs" @click="ui.toggleTheme()">
            <Sun v-if="ui.theme === 'dark'" :size="12" /><Moon v-else :size="12" />
            {{ ui.theme === 'dark' ? '切换浅色' : '切换深色' }}
          </button>
        </div>
      </Panel>
    </div>

    <Panel class="mt-3" title="关键依赖与平台能力" subtitle="缺失项会被如实标记，不使用静态假数据">
      <table class="ft-table">
        <thead>
          <tr>
            <th class="w-[140px]">项</th>
            <th class="w-[120px]">状态</th>
            <th>说明</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in envRows" :key="row.label">
            <td class="text-ink">{{ row.label }}</td>
            <td><StatusPill :label="row.status" :tone="row.tone" /></td>
            <td class="text-muted">{{ row.note }}</td>
          </tr>
        </tbody>
      </table>
    </Panel>

    <Panel class="mt-3" title="已知限制" subtitle="在无对应工具链的机器上如实呈现">
      <ul class="space-y-2 text-2xs leading-relaxed text-muted">
        <li class="flex items-start gap-1.5">
          <FolderCog :size="12" class="mt-[1px] shrink-0" />
          桌面壳（Tauri 2）需要 Rust 与 MSVC 构建工具；本机未安装，当前以 Core + 前端同源方式运行，打包时再启用壳工程。
        </li>
        <li class="flex items-start gap-1.5">
          <FolderCog :size="12" class="mt-[1px] shrink-0" />
          WSL 交互需要 <span class="font-mono">wsl.exe</span> 可执行；若系统未启用 WSL，WSL 运行时卡片会显示不可用原因而非隐藏。
        </li>
      </ul>
    </Panel>
  </div>
</template>
