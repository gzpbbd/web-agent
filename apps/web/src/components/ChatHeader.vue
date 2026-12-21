<script setup lang="ts">
import { computed } from "vue";
import { Menu, Pencil, ShieldCheck, Trash2 } from "lucide-vue-next";
import {
  currentConversation,
  isBusy,
  openSidebar,
  setView,
  state,
  type ViewKey,
} from "../stores/chat";

const emit = defineEmits<{ rename: []; delete: [] }>();

const tabs: ReadonlyArray<{ key: ViewKey; label: string }> = [
  { key: "chat", label: "对话" },
  { key: "trace", label: "轨迹" },
  { key: "stats", label: "统计" },
];

const title = computed(() => currentConversation.value?.title ?? "新会话");
</script>

<template>
  <header class="chat-header">
    <div class="header-inner">
      <div class="header-main">
        <button class="menu-button" type="button" aria-label="打开侧栏" @click="openSidebar">
          <Menu :size="19" />
        </button>
        <div class="title-block">
          <h1 class="title" :title="title">{{ title }}</h1>
          <span class="mode-chip">
            <ShieldCheck :size="12" :stroke-width="1.9" />
            标准模式
          </span>
        </div>
        <div v-if="currentConversation" class="header-actions">
          <button
            class="icon-button"
            type="button"
            title="重命名对话"
            aria-label="重命名对话"
            @click="emit('rename')"
          >
            <Pencil :size="14.5" />
          </button>
          <button
            class="icon-button"
            type="button"
            title="删除对话"
            aria-label="删除对话"
            :disabled="isBusy"
            @click="emit('delete')"
          >
            <Trash2 :size="14.5" />
          </button>
        </div>
      </div>

      <nav class="tabs" role="tablist" aria-label="对话视图">
        <button
          v-for="tab in tabs"
          :key="tab.key"
          class="tab"
          :class="{ active: state.view === tab.key }"
          type="button"
          role="tab"
          :aria-selected="state.view === tab.key"
          @click="setView(tab.key)"
        >
          {{ tab.label }}
        </button>
      </nav>
    </div>
  </header>
</template>

<style scoped>
.chat-header {
  flex: 0 0 auto;
  padding: 15px 28px 0;
  background: var(--paper);
}

.header-inner {
  max-width: 900px;
  margin: 0 auto;
}

.header-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 38px;
}

.menu-button {
  display: none;
  width: 34px;
  height: 34px;
  place-items: center;
  border-radius: 9px;
  color: var(--ink-soft);
  flex: 0 0 auto;
}

.menu-button:hover {
  background: rgba(27, 29, 27, 0.055);
}

.title-block {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1;
  min-width: 0;
}

.title {
  color: var(--ink);
  font-family: var(--font-display);
  font-size: 16.5px;
  font-weight: 600;
  letter-spacing: -0.012em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: min(58vw, 560px);
}

.mode-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  padding: 3px 8px 3px 7px;
  border-radius: 999px;
  background: rgba(27, 29, 27, 0.038);
  color: var(--muted);
  font-size: 11px;
  line-height: 1.5;
  white-space: nowrap;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 1px;
  opacity: 0;
  transition: opacity 0.15s var(--ease);
}

.chat-header:hover .header-actions,
.header-actions:focus-within {
  opacity: 1;
}

.icon-button {
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  color: var(--muted);
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.icon-button:hover:not(:disabled) {
  background: rgba(27, 29, 27, 0.055);
  color: var(--ink);
}

.icon-button:disabled {
  opacity: 0.32;
}

.tabs {
  display: flex;
  align-items: center;
  gap: 26px;
  height: 39px;
  margin-top: 9px;
}

.tab {
  position: relative;
  padding: 0 2px 10px;
  color: var(--muted);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.2;
  border-bottom: 2px solid transparent;
  transition:
    color 0.14s var(--ease),
    border-color 0.14s var(--ease);
}

.tab:hover {
  color: var(--ink-soft);
}

.tab.active {
  color: var(--accent);
  font-weight: 600;
  border-bottom-color: var(--accent);
}

@media (max-width: 900px) {
  .chat-header {
    padding: 10px 16px 0;
  }

  .menu-button {
    display: grid;
  }

  .title {
    font-size: 15px;
    max-width: 46vw;
  }

  .header-actions {
    opacity: 1;
  }

  .tabs {
    gap: 22px;
    margin-top: 6px;
  }
}

@media (max-width: 520px) {
  .mode-chip {
    display: none;
  }
}
</style>
