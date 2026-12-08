<script setup lang="ts">
import { computed } from 'vue';

type Tone = 'ok' | 'warn' | 'bad' | 'neutral' | 'info';

const props = withDefaults(
  defineProps<{
    tone?: Tone;
    label: string;
    detail?: string;
    dot?: boolean;
  }>(),
  { tone: 'neutral', dot: true },
);

const toneClass = computed(() => {
  const map: Record<Tone, string> = {
    ok: 'text-ok border-ok/35 bg-ok/10',
    warn: 'text-warn border-warn/35 bg-warn/10',
    bad: 'text-bad border-bad/35 bg-bad/10',
    info: 'text-info border-info/35 bg-info/10',
    neutral: 'text-muted border-line bg-surface',
  };
  return map[props.tone];
});

const dotClass = computed(() => {
  const map: Record<Tone, string> = {
    ok: 'bg-ok',
    warn: 'bg-warn',
    bad: 'bg-bad',
    info: 'bg-info',
    neutral: 'bg-muted/70',
  };
  return map[props.tone];
});
</script>

<template>
  <span
    class="inline-flex h-[20px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded border px-1.5 text-2xs font-medium"
    :class="toneClass"
    :title="detail"
  >
    <span v-if="dot" class="status-dot" :class="dotClass" />
    {{ label }}
  </span>
</template>
