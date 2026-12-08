<script setup lang="ts">
defineProps<{
  title?: string;
  subtitle?: string;
  dense?: boolean;
}>();
</script>

<template>
  <section class="ft-panel overflow-hidden">
    <header v-if="title || $slots.actions" class="flex items-center justify-between gap-3 border-b border-line px-4 py-2.5">
      <div class="min-w-0">
        <h2 class="truncate text-xs font-semibold tracking-wide text-ink">{{ title }}</h2>
        <p v-if="subtitle" class="mt-0.5 truncate text-2xs text-muted">{{ subtitle }}</p>
      </div>
      <div v-if="$slots.actions" class="flex shrink-0 items-center gap-1.5">
        <slot name="actions" />
      </div>
    </header>
    <div :class="dense ? '' : 'p-4'">
      <slot />
    </div>
  </section>
</template>
