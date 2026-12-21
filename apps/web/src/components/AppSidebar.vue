<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { ChevronDown, Folder, Plus, Search, X } from "lucide-vue-next";
import BrandMark from "./BrandMark.vue";
import {
  engineLabel,
  selectConversation as select,
  startNewChat,
  state,
} from "../stores/chat";

const query = ref("");
const searchOpen = ref(false);
const searchInput = ref<HTMLInputElement | null>(null);
const collapsed = ref(false);

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return state.conversations;
  return state.conversations.filter((conversation) =>
    conversation.title.toLowerCase().includes(q),
  );
});

const initial = computed(() => Array.from(state.user?.displayName ?? "本")[0] ?? "本");

const statusText = computed(() => {
  if (!state.serviceReachable) return "管理端不可达";
  if (!state.engineOnline) return "引擎离线";
  return `引擎在线 · ${engineLabel.value}`;
});

const statusClass = computed(() => {
  if (!state.serviceReachable) return "status-down";
  if (!state.engineOnline) return "status-offline";
  return "status-ok";
});

async function toggleSearch(): Promise<void> {
  searchOpen.value = !searchOpen.value;
  if (!searchOpen.value) {
    query.value = "";
    return;
  }
  await nextTick();
  searchInput.value?.focus();
}

function closeSearch(): void {
  query.value = "";
  searchOpen.value = false;
}

async function choose(id: string): Promise<void> {
  query.value = "";
  searchOpen.value = false;
  await select(id);
}

function newChat(): void {
  query.value = "";
  searchOpen.value = false;
  startNewChat();
}
</script>

<template>
  <aside class="sidebar" :class="{ open: state.sidebarOpen }" aria-label="工作区导航">
    <div class="brand-row">
      <BrandMark :size="27" />
      <span class="brand-name">web-agent</span>
      <span class="brand-tag">HARNESS</span>
    </div>

    <button class="new-chat" type="button" @click="newChat">
      <span class="new-chat-icon"><Plus :size="15" :stroke-width="2" /></span>
      <span>新会话</span>
    </button>

    <div class="workspace-head">
      <span class="section-label">工作区</span>
      <button
        class="ghost-button"
        type="button"
        :aria-label="searchOpen ? '关闭搜索' : '搜索对话'"
        :aria-expanded="searchOpen"
        @click="toggleSearch"
      >
        <X v-if="searchOpen" :size="15" />
        <Search v-else :size="15" />
      </button>
    </div>

    <Transition name="search">
      <div v-if="searchOpen" class="search-box">
        <Search :size="14" class="search-icon" />
        <input
          ref="searchInput"
          v-model="query"
          type="search"
          placeholder="搜索对话…"
          aria-label="搜索对话"
          @keydown.esc="closeSearch"
        />
        <button
          v-if="query"
          class="search-clear"
          type="button"
          aria-label="清除搜索"
          @click="query = ''"
        >
          <X :size="13" />
        </button>
      </div>
    </Transition>

    <div class="workspace-block">
      <button
        class="workspace-row"
        type="button"
        :aria-expanded="!collapsed"
        aria-controls="conversation-list"
        @click="collapsed = !collapsed"
      >
        <ChevronDown :size="13" class="chevron" :class="{ collapsed }" />
        <Folder :size="15" class="folder-icon" />
        <span class="workspace-name">{{ state.workspaceName }}</span>
        <span class="workspace-count">{{ state.conversations.length }}</span>
      </button>

      <div v-show="!collapsed" id="conversation-list" class="conv-list">
        <button
          v-for="conversation in filtered"
          :key="conversation.id"
          type="button"
          class="conv-item"
          :class="{ active: conversation.id === state.currentId }"
          :aria-current="conversation.id === state.currentId ? 'page' : undefined"
          :title="conversation.title"
          @click="choose(conversation.id)"
        >
          <span
            class="conv-dot"
            :class="{ live: conversation.id === state.currentId && state.streaming }"
          ></span>
          <span class="conv-title">{{ conversation.title }}</span>
        </button>
        <p v-if="filtered.length === 0" class="conv-empty">
          {{ query ? "没有匹配的对话" : "还没有对话，写下第一句吧" }}
        </p>
      </div>
    </div>

    <div class="sidebar-foot">
      <div class="user-card">
        <div class="avatar" aria-hidden="true">{{ initial }}</div>
        <div class="user-meta">
          <div class="user-name">{{ state.user?.displayName ?? "本地用户" }}</div>
          <div class="user-sub" :class="statusClass" :title="statusText">
            <span class="status-dot"></span>
            <span class="status-text">{{ statusText }}</span>
          </div>
        </div>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  width: var(--sidebar-w);
  flex: 0 0 var(--sidebar-w);
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 20px 14px 12px;
  background: var(--bg);
  border-right: 1px solid var(--line);
  overflow: hidden;
}

.brand-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 8px;
  height: 32px;
}

.brand-name {
  font-family: var(--font-display);
  font-size: 19px;
  font-weight: 700;
  letter-spacing: -0.035em;
  color: var(--ink);
  line-height: 1;
  transform: translateY(-1px);
}

.brand-tag {
  font-family: var(--font-mono);
  font-size: 8.5px;
  font-weight: 600;
  letter-spacing: 0.12em;
  color: #f5f5ef;
  background: var(--ink);
  border-radius: 4px;
  padding: 3px 5px 2px 6px;
  margin-left: 1px;
  transform: translateY(1px);
}

.new-chat {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  margin-top: 20px;
  padding: 8px 11px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
  box-shadow: 0 1px 2px rgba(22, 26, 20, 0.035);
  color: var(--ink);
  font-size: 13.5px;
  font-weight: 600;
  text-align: left;
  transition:
    border-color 0.15s var(--ease),
    box-shadow 0.15s var(--ease),
    transform 0.15s var(--ease);
}

.new-chat:hover {
  border-color: var(--line-strong);
  box-shadow: 0 3px 10px rgba(22, 26, 20, 0.06);
  transform: translateY(-1px);
}

.new-chat-icon {
  width: 24px;
  height: 24px;
  display: grid;
  place-items: center;
  border: 1px solid var(--line-strong);
  border-radius: 50%;
  color: var(--ink-soft);
}

.workspace-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 24px 8px 7px;
}

.section-label {
  color: var(--faint);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.09em;
}

.ghost-button {
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border-radius: 7px;
  color: var(--faint);
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.ghost-button:hover {
  background: rgba(27, 29, 27, 0.055);
  color: var(--ink-soft);
}

.search-box {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 9px;
  margin: 0 2px 6px;
  border: 1px solid var(--line-strong);
  border-radius: 9px;
  background: var(--surface);
  box-shadow: 0 0 0 3px rgba(49, 94, 231, 0.07);
}

.search-icon {
  color: var(--faint);
  flex: 0 0 auto;
}

.search-box input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  font-size: 12.5px;
}

.search-box input::placeholder {
  color: var(--faint);
}

.search-box input::-webkit-search-cancel-button {
  display: none;
}

.search-clear {
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 5px;
  color: var(--faint);
}

.search-clear:hover {
  background: var(--code-bg);
  color: var(--ink);
}

.search-enter-active,
.search-leave-active {
  transition:
    opacity 0.15s var(--ease),
    transform 0.15s var(--ease);
}

.search-enter-from,
.search-leave-to {
  opacity: 0;
  transform: translateY(-3px);
}

.workspace-block {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.workspace-row {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  padding: 7px 8px;
  border-radius: 8px;
  color: var(--ink-soft);
  font-size: 13px;
  font-weight: 600;
  text-align: left;
}

.workspace-row:hover {
  background: rgba(27, 29, 27, 0.04);
}

.chevron {
  color: var(--faint);
  transition: transform 0.18s var(--ease);
  flex: 0 0 auto;
}

.chevron.collapsed {
  transform: rotate(-90deg);
}

.folder-icon {
  color: var(--ink-soft);
  flex: 0 0 auto;
}

.workspace-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-count {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 500;
  color: var(--faint);
}

.conv-list {
  flex: 1;
  margin: 4px 4px 0 15px;
  padding: 2px 0 8px 12px;
  border-left: 1px solid #e1e2d9;
  display: flex;
  flex-direction: column;
  gap: 1px;
  overflow-y: auto;
  min-height: 0;
}

.conv-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 7px 9px;
  border-radius: 8px;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.45;
  text-align: left;
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.conv-item:hover {
  background: rgba(27, 29, 27, 0.045);
  color: var(--ink-soft);
}

.conv-item.active {
  background: #e8e9e1;
  color: var(--ink);
  font-weight: 600;
}

.conv-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #c6c8be;
  flex: 0 0 5px;
}

.conv-item.active .conv-dot {
  background: var(--ink);
}

.conv-dot.live {
  background: var(--accent);
  box-shadow: 0 0 0 3px rgba(49, 94, 231, 0.14);
  animation: live-pulse 1.6s ease-in-out infinite;
}

@keyframes live-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 2px rgba(49, 94, 231, 0.1);
  }
  50% {
    box-shadow: 0 0 0 4px rgba(49, 94, 231, 0.2);
  }
}

.conv-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.conv-empty {
  padding: 8px 9px;
  color: var(--faint);
  font-size: 12px;
  line-height: 1.6;
}

.sidebar-foot {
  margin-top: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}

.user-card {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 7px;
  min-width: 0;
}

.avatar {
  width: 31px;
  height: 31px;
  flex: 0 0 31px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: linear-gradient(145deg, #e9dcc5, #ccb188);
  color: #47361f;
  font-size: 12.5px;
  font-weight: 700;
  box-shadow: inset 0 0 0 1px rgba(104, 79, 44, 0.08);
}

.user-meta {
  min-width: 0;
  flex: 1;
}

.user-name {
  color: var(--ink);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.35;
}

.user-sub {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 1px;
  color: var(--muted);
  font-size: 10.5px;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
}

.status-text {
  overflow: hidden;
  text-overflow: ellipsis;
}

.status-dot {
  width: 5px;
  height: 5px;
  flex: 0 0 5px;
  border-radius: 50%;
  background: var(--ok);
}

.status-offline .status-dot {
  background: #c28a2e;
}

.status-down .status-dot {
  background: var(--danger);
}

@media (max-width: 900px) {
  .sidebar {
    position: fixed;
    inset: 0 auto 0 0;
    z-index: 60;
    width: min(84vw, 302px);
    transform: translateX(-102%);
    transition: transform 0.24s var(--ease);
    box-shadow: 18px 0 50px rgba(20, 24, 18, 0.1);
  }

  .sidebar.open {
    transform: translateX(0);
  }
}
</style>
