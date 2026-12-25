<script setup lang="ts">
import { computed } from "vue";
import { state } from "../stores/chat";

const items = computed(() => state.plan ?? []);
const completed = computed(
  () => items.value.filter((item) => item.status === "completed").length,
);

const marks = {
  pending: "○",
  in_progress: "◐",
  completed: "●",
} as const;
</script>

<template>
  <section v-if="items.length" class="plan-panel" aria-label="当前计划">
    <header class="plan-head">
      <span>计划</span>
      <span class="plan-count">{{ completed }}/{{ items.length }}</span>
    </header>
    <ul class="plan-list">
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

.plan-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 7px;
  color: var(--faint);
  font-size: 10px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.plan-count {
  color: var(--muted);
  letter-spacing: 0;
  text-transform: none;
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

.status-in_progress .plan-mark {
  color: var(--accent);
}

.status-completed .plan-text {
  color: var(--faint);
  text-decoration: line-through;
}
</style>
