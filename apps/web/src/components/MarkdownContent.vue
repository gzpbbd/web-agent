<script setup lang="ts">
import { computed } from "vue";
import { copyText, renderMarkdown } from "../lib/markdown";

const props = defineProps<{ source: string; streaming?: boolean }>();

const html = computed(() => renderMarkdown(props.source));

async function handleClick(event: MouseEvent): Promise<void> {
  const target = event.target as HTMLElement | null;
  const button = target?.closest<HTMLButtonElement>("button.code-copy");
  if (!button) return;
  const code = button.getAttribute("data-code") ?? "";
  const copied = await copyText(code);
  if (!copied) return;
  button.textContent = "已复制";
  button.classList.add("copied");
  window.setTimeout(() => {
    if (!button.isConnected) return;
    button.textContent = "复制";
    button.classList.remove("copied");
  }, 1500);
}
</script>

<template>
  <div
    class="markdown-body"
    :class="{ 'markdown-streaming': streaming }"
    v-html="html"
    @click="handleClick"
  ></div>
</template>
