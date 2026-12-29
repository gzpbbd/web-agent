<script setup lang="ts">
import { computed, ref } from "vue";
import { CalendarClock, ChevronDown, Pause, Play, Trash2 } from "lucide-vue-next";
import type { ScheduledTaskDto } from "@web-agent/contracts";
import { removeSchedule, state, toggleSchedule } from "../stores/chat";

const items = computed(() => state.schedules);
const enabledCount = computed(() => items.value.filter((item) => item.enabled).length);
const expanded = ref(true);

/** 下次触发中最近的一个（本地时区展示）。 */
const nextTask = computed(() =>
  [...items.value]
    .filter((item) => item.enabled)
    .sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt))[0] ?? null,
);

function formatRun(task: ScheduledTaskDto, iso: string): string {
  const date = new Date(iso);
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: task.timezone,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

/** 定时任务删除后不会再触发：先确认一次，避免误点。 */
function confirmRemove(task: ScheduledTaskDto): void {
  if (!window.confirm(`确定删除定时任务「${task.title}」？删除后不会再按时触发。`)) return;
  void removeSchedule(task.id);
}
</script>

<template>
  <section v-if="items.length" class="schedule-panel" aria-label="定时任务">
    <header class="schedule-head" @click="expanded = !expanded">
      <CalendarClock :size="13" :stroke-width="1.9" />
      <span class="schedule-title">定时任务</span>
      <span class="schedule-count">{{ enabledCount }}/{{ items.length }} 启用</span>
      <span v-if="nextTask" class="schedule-next">
        下次：{{ formatRun(nextTask, nextTask.nextRunAt) }} · {{ nextTask.title }}
      </span>
      <button
        class="schedule-toggle"
        type="button"
        :aria-expanded="expanded"
        :aria-label="expanded ? '收起定时任务' : '展开定时任务'"
        :title="expanded ? '收起' : '展开'"
        @click.stop="expanded = !expanded"
      >
        <ChevronDown :size="14" :class="{ open: expanded }" />
      </button>
    </header>

    <ul v-if="expanded" class="schedule-list">
      <li v-for="task in items" :key="task.id" class="schedule-item" :class="{ paused: !task.enabled }">
        <div class="task-main">
          <span class="task-name" :title="task.prompt">{{ task.title }}</span>
          <span class="task-meta">
            {{ task.cron }} · {{ task.timezone }} · 下次 {{ formatRun(task, task.nextRunAt) }}
            <template v-if="task.lastRunAt"> · 上次 {{ formatRun(task, task.lastRunAt) }}</template>
          </span>
        </div>
        <div class="task-actions">
          <button
            class="task-action"
            type="button"
            :aria-label="task.enabled ? `暂停定时任务 ${task.title}` : `启用定时任务 ${task.title}`"
            :title="task.enabled ? '暂停' : '启用'"
            @click="toggleSchedule(task)"
          >
            <Pause v-if="task.enabled" :size="12" />
            <Play v-else :size="12" />
          </button>
          <button
            class="task-action danger"
            type="button"
            :aria-label="`删除定时任务 ${task.title}`"
            title="删除"
            @click="confirmRemove(task)"
          >
            <Trash2 :size="12" />
          </button>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.schedule-panel {
  margin: 0 0 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--paper);
  box-shadow: var(--shadow-card);
  overflow: hidden;
}

.schedule-head {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 8px 10px 8px 12px;
  color: var(--muted);
  font-size: 11.5px;
  cursor: pointer;
  user-select: none;
}

.schedule-title {
  color: var(--ink-soft);
  font-weight: 600;
}

.schedule-count {
  color: var(--faint);
  font-variant-numeric: tabular-nums;
}

.schedule-next {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.schedule-toggle {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  margin-left: auto;
  border-radius: 6px;
  color: var(--faint);
}

.schedule-toggle:hover {
  background: rgba(20, 22, 24, 0.055);
  color: var(--ink-soft);
}

.schedule-toggle svg {
  transition: transform 0.16s var(--ease);
}

.schedule-toggle svg.open {
  transform: rotate(180deg);
}

.schedule-list {
  margin: 0;
  padding: 0 6px 6px;
  list-style: none;
  border-top: 1px solid var(--line);
}

.schedule-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 6px 7px 8px;
  border-radius: 8px;
}

.schedule-item + .schedule-item {
  border-top: 1px dashed var(--line);
  border-radius: 0 0 8px 8px;
}

.schedule-item:hover {
  background: rgba(20, 22, 24, 0.03);
}

.schedule-item.paused .task-name {
  color: var(--faint);
  text-decoration: line-through;
}

.task-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.task-name {
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-meta {
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 10.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-actions {
  display: flex;
  gap: 2px;
  flex: 0 0 auto;
}

.task-action {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  color: var(--muted);
}

.task-action:hover {
  background: rgba(20, 22, 24, 0.06);
  color: var(--ink);
}

.task-action.danger:hover {
  background: #fbece9;
  color: var(--danger);
}
</style>
