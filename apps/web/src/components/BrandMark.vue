<script setup lang="ts">
withDefaults(defineProps<{ size?: number }>(), { size: 28 });
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 32 32"
    class="brand-mark"
    aria-hidden="true"
    focusable="false"
  >
    <rect width="32" height="32" rx="9" fill="currentColor" />
    <path
      d="M7.5 11.2 12 21l4-8.3 4 8.3 4.5-9.8"
      fill="none"
      stroke="#fcfcfa"
      stroke-width="1.9"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <circle cx="24.5" cy="21" r="1.9" fill="#7f9aff" />
  </svg>
</template>

<style scoped>
.brand-mark {
  display: block;
  flex: 0 0 auto;
  color: var(--ink);
}
</style>
