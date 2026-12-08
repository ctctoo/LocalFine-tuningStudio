<script setup lang="ts">
defineProps<{
  title: string;
  description?: string;
  icon?: boolean;
}>();
</script>

<template>
  <div class="flex flex-col items-center justify-center px-6 py-12 text-center">
    <div class="mb-3 flex h-9 w-9 items-center justify-center rounded-md border border-line bg-surface text-muted">
      <slot name="icon">
        <span class="text-sm">·</span>
      </slot>
    </div>
    <p class="text-xs font-medium text-ink">{{ title }}</p>
    <p v-if="description" class="mt-1 max-w-md text-2xs leading-relaxed text-muted">{{ description }}</p>
    <div v-if="$slots.action" class="mt-3">
      <slot name="action" />
    </div>
  </div>
</template>
