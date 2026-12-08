<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { Moon, RefreshCw, Sun } from 'lucide-vue-next';
import AppSidebar from '@/components/AppSidebar.vue';
import ToastHost from '@/components/ToastHost.vue';
import StatusPill from '@/components/StatusPill.vue';
import { useSystemStore } from '@/stores/system';
import { useUiStore } from '@/stores/ui';

const system = useSystemStore();
const ui = useUiStore();
const route = useRoute();

const title = computed(() => (route.meta.title as string | undefined) ?? 'FineTune Studio');
const gpu = computed(() => system.gpu);

onMounted(async () => {
  ui.initTheme();
  await system.bootstrap();
});

async function refresh(): Promise<void> {
  await system.refreshProbe('all');
  if (system.error) ui.toast('bad', '探测失败', system.error);
  else ui.toast('ok', '环境探测已刷新');
}
</script>

<template>
  <div class="flex h-full min-h-0 w-full overflow-hidden bg-surface">
    <AppSidebar>
      <template #footer>
        <div class="flex items-center justify-between">
          <span>v0.1.0 · Phase 1</span>
          <span class="flex items-center gap-1.5">
            <span class="status-dot" :class="system.connected ? 'bg-ok' : 'bg-bad'" />
            {{ system.connected ? 'Core 已连接' : 'Core 离线' }}
          </span>
        </div>
      </template>
    </AppSidebar>

    <div class="flex min-w-0 flex-1 flex-col">
      <header class="flex h-[46px] shrink-0 items-center justify-between gap-4 border-b border-line bg-elevated/40 px-4">
        <div class="flex min-w-0 items-baseline gap-3">
          <h1 class="truncate text-[13px] font-semibold tracking-tight text-ink">{{ title }}</h1>
          <span class="hidden truncate text-2xs text-muted sm:inline">
            {{ system.osCaption }}
          </span>
        </div>

        <div class="flex shrink-0 items-center gap-2">
          <div
            v-if="gpu"
            class="hidden items-center gap-2 rounded-md border border-line bg-surface px-2 py-[3px] text-2xs text-muted md:flex"
            :title="`${gpu.name} · 驱动 ${gpu.driverVersion}${gpu.cudaVersion ? ` · CUDA ${gpu.cudaVersion}` : ''}`"
          >
            <span class="status-dot bg-ok" />
            <span class="max-w-[180px] truncate font-medium text-ink">{{ gpu.name.replace('NVIDIA GeForce ', '') }}</span>
            <span class="font-mono">{{ gpu.memoryUsedMiB }}/{{ gpu.memoryTotalMiB }} MiB</span>
          </div>

          <StatusPill
            :tone="system.socketState === 'open' ? 'ok' : system.socketState === 'connecting' ? 'info' : 'bad'"
            :label="system.socketState === 'open' ? '实时' : system.socketState === 'connecting' ? '连接中' : '断开'"
            :detail="system.socketDetail"
          />

          <button class="ft-btn ft-btn-ghost h-[26px] w-[26px] p-0" title="重新探测环境" :disabled="system.refreshing" @click="refresh">
            <RefreshCw :size="13" :class="system.refreshing || system.loadingProbe ? 'animate-spin' : ''" />
          </button>
          <button class="ft-btn ft-btn-ghost h-[26px] w-[26px] p-0" title="切换主题" @click="ui.toggleTheme()">
            <Sun v-if="ui.theme === 'dark'" :size="13" />
            <Moon v-else :size="13" />
          </button>
        </div>
      </header>

      <main class="min-h-0 flex-1 overflow-y-auto">
        <RouterView v-slot="{ Component }">
          <component :is="Component" />
        </RouterView>
      </main>

      <footer class="flex h-[24px] shrink-0 items-center justify-between border-t border-line bg-elevated/40 px-3 text-[10px] text-muted">
        <div class="flex items-center gap-3">
          <span class="flex items-center gap-1.5">
            <span class="status-dot" :class="system.coreOnline ? 'bg-ok' : 'bg-bad'" />
            Core {{ system.coreOnline ? '在线' : '离线' }}
          </span>
          <span v-if="system.worker">Worker: {{ system.worker.state }}{{ system.worker.pid ? ` (pid ${system.worker.pid})` : '' }}</span>
          <span v-else>Worker: 未启动</span>
          <span v-if="system.probeStep">探测中: {{ system.probeStep }}</span>
        </div>
        <div class="flex items-center gap-3">
          <span v-if="system.coreInfo" class="truncate">数据目录: {{ system.coreInfo.dataDir }}</span>
          <span v-if="system.report">schema v{{ system.coreInfo?.schemaVersion ?? '?' }}</span>
        </div>
      </footer>
    </div>

    <ToastHost />
  </div>
</template>
