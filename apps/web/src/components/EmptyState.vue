<script setup lang="ts">
import { ArrowUpRight, Clock, Code, Compass } from "lucide-vue-next";
import BrandMark from "./BrandMark.vue";

defineProps<{ disabled?: boolean; modelLabel?: string }>();
const emit = defineEmits<{ suggest: [prompt: string] }>();

const suggestions = [
  {
    title: "现在几点了？",
    hint: "看一次真实的工具调用",
    prompt: "现在几点了？",
    icon: Clock,
  },
  {
    title: "写一个防抖函数",
    hint: "返回可复制的 TypeScript 代码",
    prompt: "帮我写一个 TypeScript 防抖函数",
    icon: Code,
  },
  {
    title: "你能做什么？",
    hint: "了解这个版本已经实现的能力",
    prompt: "你能做什么？",
    icon: Compass,
  },
] as const;
</script>

<template>
  <section class="empty">
    <div class="empty-mark">
      <BrandMark :size="46" />
    </div>
    <p class="eyebrow">WEB-AGENT / 新会话</p>
    <h2 class="empty-title">从一句话开始。</h2>
    <p class="lede">
      每一轮对话都会写进 PostgreSQL；模型、工具调用和用量都摊开给你看。刷新页面，它还在。
    </p>

    <div class="suggestions" aria-label="试试这些">
      <button
        v-for="item in suggestions"
        :key="item.prompt"
        type="button"
        class="suggestion"
        :disabled="disabled"
        @click="emit('suggest', item.prompt)"
      >
        <span class="suggestion-icon"><component :is="item.icon" :size="16" /></span>
        <span class="suggestion-copy">
          <span class="suggestion-title">{{ item.title }}</span>
          <span class="suggestion-hint">{{ item.hint }}</span>
        </span>
        <ArrowUpRight :size="14" class="suggestion-arrow" />
      </button>
    </div>

    <p class="empty-note">
      <template v-if="disabled">Harness 引擎暂时离线，启动后就可以开始对话。</template>
      <template v-else>
        当前模型：{{ modelLabel ?? "Harness 引擎" }} · 对话会自动保存在本机
      </template>
    </p>
  </section>
</template>

<style scoped>
.empty {
  width: 100%;
  margin: 0;
  padding: clamp(34px, 8vh, 86px) 0 26px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}

.empty-mark {
  width: 64px;
  height: 64px;
  display: grid;
  place-items: center;
  border-radius: 19px;
  background: #f0f0e9;
  border: 1px solid var(--line);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.75);
  margin-bottom: 25px;
}

.eyebrow {
  margin: 0 0 13px;
  color: var(--faint);
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 500;
  letter-spacing: 0.12em;
}

.empty-title {
  margin: 0;
  color: var(--ink);
  font-family: var(--font-display);
  font-size: clamp(32px, 4.2vw, 46px);
  font-weight: 640;
  letter-spacing: -0.04em;
  line-height: 1.13;
}

.lede {
  max-width: 660px;
  margin: 15px 0 0;
  color: var(--muted);
  font-size: 14px;
  line-height: 1.78;
}

.suggestions {
  width: 100%;
  max-width: 790px;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin-top: 36px;
}

.suggestion {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  min-width: 0;
  padding: 13px 12px 13px 13px;
  border: 1px solid var(--line);
  border-radius: 13px;
  background: rgba(255, 255, 255, 0.65);
  text-align: left;
  transition:
    transform 0.16s var(--ease),
    border-color 0.16s var(--ease),
    box-shadow 0.16s var(--ease),
    background 0.16s var(--ease);
}

.suggestion:hover:not(:disabled) {
  transform: translateY(-2px);
  border-color: #cfd4e8;
  background: var(--surface);
  box-shadow: 0 8px 20px rgba(28, 35, 25, 0.055);
}

.suggestion:disabled {
  opacity: 0.5;
}

.suggestion-icon {
  flex: 0 0 26px;
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  background: var(--accent-soft);
  color: var(--accent-ink);
}

.suggestion-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}

.suggestion-title {
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.45;
}

.suggestion-hint {
  color: var(--faint);
  font-size: 10.5px;
  line-height: 1.45;
}

.suggestion-arrow {
  flex: 0 0 auto;
  margin-top: 2px;
  color: var(--faint);
  transition:
    color 0.15s var(--ease),
    transform 0.15s var(--ease);
}

.suggestion:hover:not(:disabled) .suggestion-arrow {
  color: var(--accent);
  transform: translate(1px, -1px);
}

.empty-note {
  margin: 17px 0 0;
  color: var(--faint);
  font-size: 11px;
  line-height: 1.6;
}

@media (max-width: 760px) {
  .empty {
    padding-top: 30px;
    align-items: stretch;
  }

  .empty-title {
    font-size: 32px;
  }

  .suggestions {
    grid-template-columns: 1fr;
    margin-top: 24px;
  }

  .empty-note {
    text-align: left;
  }
}
</style>
