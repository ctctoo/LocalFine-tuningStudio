<script setup lang="ts">
import { useUiStore } from '@/stores/ui';
import { X } from 'lucide-vue-next';

const ui = useUiStore();

const toneClass: Record<string, string> = {
  ok: 'border-ok/40',
  warn: 'border-warn/40',
  bad: 'border-bad/40',
  info: 'border-info/40',
};
</script>

<template>
  <div class="pointer-events-none fixed bottom-8 right-4 z-50 flex w-[320px] flex-col gap-2">
    <div
      v-for="toast in ui.toasts"
      :key="toast.id"
      class="pointer-events-auto rounded-card border bg-elevated px-3 py-2.5 shadow-lg shadow-black/10"
      :class="toneClass[toast.tone]"
    >
      <div class="flex items-start gap-2">
        <p class="flex-1 text-xs leading-snug text-ink">{{ toast.message }}</p>
        <button class="text-muted hover:text-ink" @click="ui.dismiss(toast.id)">
          <X :size="13" />
        </button>
      </div>
      <p v-if="toast.detail" class="mt-1 break-all font-mono text-[10px] leading-relaxed text-muted">{{ toast.detail }}</p>
    </div>
  </div>
</template>
