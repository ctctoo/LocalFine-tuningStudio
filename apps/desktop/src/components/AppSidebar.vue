<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import {
  Activity,
  Boxes,
  BrainCircuit,
  Database,
  FlaskConical,
  Gauge,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  Settings,
  Terminal,
} from 'lucide-vue-next';

const route = useRoute();

const groups = [
  {
    label: '工作区',
    items: [
      { to: '/', name: 'dashboard', label: '总览', icon: LayoutDashboard },
      { to: '/models', name: 'models', label: '模型', icon: Boxes },
      { to: '/datasets', name: 'datasets', label: '数据集', icon: Database },
      { to: '/training', name: 'training', label: '训练配置', icon: BrainCircuit },
      { to: '/tasks', name: 'tasks', label: '任务', icon: ListChecks },
      { to: '/experiments', name: 'experiments', label: '实验', icon: FlaskConical },
      { to: '/evaluations', name: 'evaluations', label: '评估', icon: Gauge },
      { to: '/runner', name: 'runner', label: '运行模型', icon: MessageSquare },
    ],
  },
  {
    label: '系统',
    items: [
      { to: '/environments', name: 'environments', label: '环境', icon: Terminal },
      { to: '/settings', name: 'settings', label: '设置', icon: Settings },
    ],
  },
];

const activeName = computed(() => route.name);
</script>

<template>
  <aside class="flex w-[214px] shrink-0 flex-col border-r border-line bg-surface">
    <div class="flex h-[46px] items-center gap-2 border-b border-line px-3.5">
      <div class="flex h-6 w-6 items-center justify-center rounded-[6px] bg-accent/15 text-accent">
        <Activity :size="14" :stroke-width="2.2" />
      </div>
      <div class="leading-none">
        <div class="text-[12.5px] font-semibold tracking-tight text-ink">FineTune Studio</div>
        <div class="mt-[3px] text-[10px] uppercase tracking-[0.1em] text-muted">local llm workbench</div>
      </div>
    </div>

    <nav class="flex-1 overflow-y-auto px-2 py-3">
      <div v-for="group in groups" :key="group.label" class="mb-4 last:mb-0">
        <div class="px-2 pb-1.5 text-[10px] font-medium uppercase tracking-[0.12em] text-muted/70">
          {{ group.label }}
        </div>
        <RouterLink
          v-for="item in group.items"
          :key="item.name"
          :to="item.to"
          class="group mb-0.5 flex h-[29px] items-center gap-2 rounded-md px-2 text-xs transition-colors"
          :class="
            activeName === item.name
              ? 'bg-elevated text-ink shadow-[inset_0_0_0_1px_rgb(var(--ft-line))]'
              : 'text-muted hover:bg-elevated/60 hover:text-ink'
          "
        >
          <component :is="item.icon" :size="14" :stroke-width="1.9" :class="activeName === item.name ? 'text-accent' : ''" />
          <span class="truncate">{{ item.label }}</span>
          <span v-if="activeName === item.name" class="ml-auto h-1 w-1 rounded-full bg-accent" />
        </RouterLink>
      </div>
    </nav>

    <div class="border-t border-line px-3.5 py-2.5 text-[10px] leading-relaxed text-muted">
      <slot name="footer" />
    </div>
  </aside>
</template>
