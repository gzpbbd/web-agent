<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { ChevronUp } from "lucide-vue-next";
import type { TodoItem } from "@web-agent/contracts";
import { state } from "../stores/chat";

const items = computed(() => state.plan ?? []);
const completed = computed(
  () => items.value.filter((item) => item.status === "completed").length,
);
const live = computed(() => state.streaming !== null);
const current = computed<TodoItem | null>(
  () =>
    items.value.find((item) => item.status === "in_progress") ??
    items.value.find((item) => item.status === "pending") ??
    null,
);
const allDone = computed(() => items.value.length > 0 && completed.value === items.value.length);

/**
 * todo 挂在输入区上方（不占对话顶部）：收起时只占一行「计划 1/3 · 当前步骤」，
 * 点开才向上展开完整清单。参考 codex 的 plan 状态条 + dsh 的 todo 行摘要。
 */
const expanded = ref(false);

// 切会话 / 新计划都先收起，避免一个会话的展开状态带到另一个会话。
watch(
  () => [state.currentId, state.plan],
  () => {
    expanded.value = false;
  },
);

const marks: Record<TodoItem["status"], string> = {
  pending: "○",
  in_progress: "◐",
  completed: "●",
};

const headline = computed<TodoItem["status"]>(() => {
  if (live.value) return current.value?.status ?? "in_progress";
  return allDone.value ? "completed" : "pending";
});

const summary = computed(() => {
  if (live.value) return current.value?.content ?? "正在规划…";
  if (allDone.value) return "全部完成";
  // 计数已经在左边显示了，这里不再重复 “已完成 0/3”。
  return "";
});
</script>

<template>
  <section v-if="items.length" class="plan-panel" :class="{ live, expanded }" aria-label="当前计划">
    <button
      class="plan-bar"
      type="button"
      :aria-expanded="expanded"
      :aria-label="expanded ? '收起计划' : '展开完整计划'"
      :title="expanded ? '收起计划' : '查看完整计划'"
      @click="expanded = !expanded"
    >
      <span class="plan-mark" :class="`mark-${headline}`" aria-hidden="true">{{ marks[headline] }}</span>
      <span class="plan-label">计划</span>
      <span class="plan-count">{{ completed }}/{{ items.length }}</span>
      <span class="plan-now">{{ summary }}</span>
      <ChevronUp :size="14" class="plan-chevron" :class="{ open: expanded }" />
    </button>
    <ul v-if="expanded" class="plan-list">
      <li
        v-for="(item, index) in items"
        :key="`${index}-${item.content}`"
        :class="`status-${item.status}`"
      >
        <span class="plan-mark" :class="`mark-${item.status}`" aria-hidden="true">{{ marks[item.status] }}</span>
        <span class="plan-text">{{ item.content }}</span>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.plan-panel {
  /* column-reverse：清单向上展开、进度条始终贴着输入区。 */
  display: flex;
  flex-direction: column-reverse;
  gap: 6px;
  width: 100%;
  max-width: 760px;
  margin: 0 auto;
}

.plan-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 34px;
  padding: 0 10px 0 12px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
  color: var(--ink-soft);
  font-size: 12.5px;
  text-align: left;
  box-shadow: var(--shadow-card);
  transition:
    border-color 0.14s var(--ease),
    background 0.14s var(--ease);
}

.plan-bar:hover {
  border-color: var(--line-strong);
  background: #fcfcfa;
}

.plan-panel.live .plan-bar {
  border-color: var(--line-strong);
  box-shadow: 0 6px 20px rgba(23, 26, 21, 0.08);
}

.plan-bar:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.plan-label {
  flex: 0 0 auto;
  color: var(--muted);
  font-weight: 600;
}

.plan-count {
  flex: 0 0 auto;
  color: var(--faint);
  font-variant-numeric: tabular-nums;
}

.plan-now {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--ink-soft);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.plan-chevron {
  flex: 0 0 auto;
  color: var(--faint);
  transition: transform 0.16s var(--ease);
}

.plan-chevron.open {
  transform: rotate(180deg);
}

.plan-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: min(38vh, 320px);
  margin: 0;
  padding: 10px 12px;
  overflow-y: auto;
  list-style: none;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: 0 10px 30px rgba(23, 26, 21, 0.1);
}

.plan-list li {
  display: flex;
  gap: 8px;
  color: var(--ink-soft);
  font-size: 12.5px;
  line-height: 1.55;
}

.plan-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.plan-mark {
  flex: 0 0 12px;
  color: var(--faint);
  font-size: 11px;
  line-height: 19px;
}

.mark-in_progress,
.status-in_progress .plan-mark {
  color: var(--accent);
}

.mark-completed,
.status-completed .plan-mark {
  color: var(--ok);
}

.status-completed .plan-text {
  color: var(--faint);
  text-decoration: line-through;
}

@media (max-width: 720px) {
  .plan-bar {
    height: 36px;
  }
}
</style>
