<script setup lang="ts">
defineProps<{
  label: string;
  value: string;
  hint?: string;
  tone?: 'default' | 'ok' | 'warn' | 'bad';
  mono?: boolean;
}>();
</script>

<template>
  <div class="border-line px-3.5 py-2.5">
    <div class="ft-label">{{ label }}</div>
    <div
      class="mt-1 truncate text-[15px] font-semibold leading-tight"
      :class="[
        mono ? 'font-mono text-[13px]' : '',
        tone === 'ok' ? 'text-ok' : tone === 'warn' ? 'text-warn' : tone === 'bad' ? 'text-bad' : 'text-ink',
      ]"
      :title="value"
    >
      {{ value }}
    </div>
    <div v-if="hint" class="mt-0.5 truncate text-2xs text-muted" :title="hint">{{ hint }}</div>
  </div>
</template>
