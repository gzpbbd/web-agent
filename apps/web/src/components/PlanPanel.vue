<script setup lang="ts">
import { computed, ref } from "vue";
import { ChevronDown } from "lucide-vue-next";
import { state } from "../stores/chat";

const items = computed(() => state.plan ?? []);
const completed = computed(
  () => items.value.filter((item) => item.status === "completed").length,
);
const live = computed(() => state.streaming !== null);
/** Run 结束后默认完整展示；运行中折叠成一行，点开可看全部。 */
const expanded = ref(false);
const current = computed(
  () =>
    items.value.find((item) => item.status === "in_progress") ??
    items.value.find((item) => item.status === "pending") ??
    null,
);
const showList = computed(() => !live.value || expanded.value);

const marks = {
  pending: "○",
  in_progress: "◐",
  completed: "●",
} as const;

function toggle(): void {
  if (live.value) expanded.value = !expanded.value;
}
</script>

<template>
  <section
    v-if="items.length"
    class="plan-panel"
    :class="{ live, expanded: live && expanded }"
    aria-label="当前计划"
  >
    <header class="plan-head" :class="{ clickable: live }" @click="toggle">
      <span class="plan-title">计划</span>
      <span class="plan-count">{{ completed }}/{{ items.length }}</span>
      <span v-if="live && current" class="plan-now">
        <span class="plan-mark" :class="`mark-${current.status}`">{{ marks[current.status] }}</span>
        {{ current.content }}
      </span>
      <button
        v-if="live"
        class="plan-toggle"
        type="button"
        :aria-expanded="expanded"
        :aria-label="expanded ? '收起计划' : '展开计划'"
        :title="expanded ? '收起计划' : '展开完整计划'"
        @click.stop="expanded = !expanded"
      >
        <ChevronDown :size="14" :class="{ open: expanded }" />
      </button>
    </header>
    <ul v-if="showList" class="plan-list">
      <li
        v-for="(item, index) in items"
        :key="`${index}-${item.content}`"
        :class="`status-${item.status}`"
      >
        <span class="plan-mark">{{ marks[item.status] }}</span>
        <span class="plan-text">{{ item.content }}</span>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.plan-panel {
  margin: 0 0 18px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: rgba(27, 29, 27, 0.025);
}

/* 运行中：吸顶 + 一行摘要（进度 + 当前步骤），不打断阅读，也能随时看进度。 */
.plan-panel.live {
  position: sticky;
  top: 6px;
  z-index: 6;
  padding: 7px 10px 7px 14px;
  background: var(--paper);
  border-color: var(--line-strong);
  box-shadow: 0 6px 20px rgba(23, 26, 21, 0.09);
}

.plan-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 7px;
  color: var(--faint);
  font-size: 10px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.plan-panel.live .plan-head {
  margin-bottom: 0;
}

.plan-panel.live.expanded .plan-head {
  margin-bottom: 8px;
}

.plan-head.clickable {
  cursor: pointer;
}

.plan-title {
  flex: 0 0 auto;
}

.plan-count {
  flex: 0 0 auto;
  color: var(--muted);
  letter-spacing: 0;
  text-transform: none;
}

.plan-now {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--ink-soft);
  font-size: 12px;
  letter-spacing: 0;
  text-transform: none;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.plan-now .plan-mark {
  flex: 0 0 auto;
}

.plan-toggle {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  margin-left: auto;
  border-radius: 6px;
  color: var(--muted);
}

.plan-toggle:hover {
  background: rgba(27, 29, 27, 0.055);
  color: var(--ink);
}

.plan-toggle svg {
  transition: transform 0.16s var(--ease);
}

.plan-toggle svg.open {
  transform: rotate(180deg);
}

.plan-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.plan-list li {
  display: flex;
  gap: 8px;
  color: var(--ink-soft);
  font-size: 12.5px;
  line-height: 1.5;
}

.plan-mark {
  flex: 0 0 12px;
  color: var(--faint);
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
</style>