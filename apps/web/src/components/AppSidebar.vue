<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import {
  ChevronDown,
  Folder,
  FolderPlus,
  Monitor,
  Pencil,
  Plus,
  Search,
  X,
} from "lucide-vue-next";
import BrandMark from "./BrandMark.vue";
import {
  deviceById,
  localDevice,
  onlineDeviceCount,
  openDeviceDialog,
  openWorkspaceDialog,
  renameWorkspace,
  selectConversation as select,
  startNewChat,
  state,
  switchUser,
} from "../stores/chat";

const query = ref("");
const searchOpen = ref(false);
const searchInput = ref<HTMLInputElement | null>(null);
const collapsedIds = ref<Set<string>>(new Set());
const editingId = ref<string | null>(null);
const editingName = ref("");

const groups = computed(() => {
  const q = query.value.trim().toLowerCase();
  return state.workspaces
    .map((workspace) => {
      const all = state.conversations.filter(
        (conversation) => conversation.workspaceId === workspace.id,
      );
      const visible = q
        ? all.filter((conversation) => conversation.title.toLowerCase().includes(q))
        : all;
      return { workspace, conversations: visible, total: all.length };
    })
    .filter((group) => !q || group.conversations.length > 0);
});

const initial = computed(() => Array.from(state.user?.displayName ?? "?" )[0] ?? "?");

/** 会话额外挂载的工作区（hover 提示）：设备名 · 目录。 */
function extraTitle(conversation: { extraWorkspaces?: Array<{ deviceName: string; workspacePath: string }> }): string {
  const extras = conversation.extraWorkspaces ?? [];
  if (extras.length === 0) return "";
  return `还挂载了：${extras.map((item) => `${item.deviceName} · ${item.workspacePath}`).join("；")}`;
}

const statusText = computed(() => {
  if (!state.serviceReachable) return "管理端不可达";
  if (!state.engineOnline) return "引擎离线";
  return "引擎在线";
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

function toggleWorkspace(id: string): void {
  const next = new Set(collapsedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  collapsedIds.value = next;
}

function isCollapsed(id: string): boolean {
  return collapsedIds.value.has(id);
}

async function choose(id: string): Promise<void> {
  query.value = "";
  searchOpen.value = false;
  await select(id);
}

function newChat(): void {
  if (state.workspaces.length === 0) {
    openWorkspaceDialog();
    return;
  }
  query.value = "";
  searchOpen.value = false;
  startNewChat();
}

function newChatIn(workspaceId: string): void {
  query.value = "";
  searchOpen.value = false;
  startNewChat(workspaceId);
}

async function onUserChange(event: Event): Promise<void> {
  const value = (event.target as HTMLSelectElement).value;
  query.value = "";
  searchOpen.value = false;
  await switchUser(value);
}

async function startRename(workspace: { id: string; name: string }): Promise<void> {
  editingId.value = workspace.id;
  editingName.value = workspace.name;
  await nextTick();
  const input = document.querySelector<HTMLInputElement>(".workspace-rename-input");
  input?.focus();
  input?.select();
}

function cancelRename(): void {
  editingId.value = null;
  editingName.value = "";
}

async function commitRename(workspace: { id: string; name: string }): Promise<void> {
  if (editingId.value !== workspace.id) return;
  const next = editingName.value.trim();
  editingId.value = null;
  editingName.value = "";
  if (!next || next === workspace.name) return;
  await renameWorkspace(workspace.id, next);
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

    <button class="device-entry" type="button" @click="openDeviceDialog">
      <Monitor :size="14" :stroke-width="1.9" />
      <span>设备</span>
      <span class="device-entry-count">{{ onlineDeviceCount }}/{{ state.devices.length }} 在线</span>
    </button>

    <div class="workspace-head">
      <span class="section-label">工作区</span>
      <div class="workspace-head-actions">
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
        <button
          class="ghost-button"
          type="button"
          aria-label="新建工作区"
          title="新建工作区"
          @click="openWorkspaceDialog"
        >
          <FolderPlus :size="15" />
        </button>
      </div>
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

    <div class="workspace-scroll">
      <section v-for="group in groups" :key="group.workspace.id" class="workspace-group">
        <div class="workspace-row" :class="{ selected: group.workspace.id === state.selectedWorkspaceId }">
          <div v-if="editingId === group.workspace.id" class="workspace-toggle workspace-rename">
            <ChevronDown :size="13" class="chevron" />
            <Folder :size="15" class="folder-icon" />
            <input
              v-model="editingName"
              class="workspace-rename-input"
              type="text"
              maxlength="60"
              aria-label="工作区名称"
              @click.stop
              @keydown.enter.prevent="commitRename(group.workspace)"
              @keydown.esc.prevent="cancelRename"
              @blur="commitRename(group.workspace)"
            />
          </div>
          <button
            v-else
            class="workspace-toggle"
            type="button"
            :aria-expanded="!isCollapsed(group.workspace.id)"
            :title="`${group.workspace.name}\n${group.workspace.path}`"
            @click="toggleWorkspace(group.workspace.id)"
          >
            <ChevronDown
              :size="13"
              class="chevron"
              :class="{ collapsed: isCollapsed(group.workspace.id) && !query }"
            />
            <Folder :size="15" class="folder-icon" />
            <span class="workspace-name">{{ group.workspace.name }}</span>
          </button>
          <template v-if="editingId !== group.workspace.id">
            <span class="workspace-count">{{ group.total }}</span>
            <button
              class="ws-add"
              type="button"
              :aria-label="`在 ${group.workspace.name} 新建会话`"
              :title="`在「${group.workspace.name}」新建会话`"
              @click="newChatIn(group.workspace.id)"
            >
              <Plus :size="13" />
            </button>
            <button
              class="ws-add"
              type="button"
              :aria-label="`重命名工作区 ${group.workspace.name}`"
              title="重命名工作区"
              @click="startRename(group.workspace)"
            >
              <Pencil :size="12" />
            </button>
          </template>
        </div>
        <div
          v-if="group.workspace.id === state.selectedWorkspaceId"
          class="workspace-path"
          :title="group.workspace.path"
        >
          <template v-if="group.workspace.deviceId !== localDevice?.id"
            >{{ deviceById(group.workspace.deviceId)?.name ?? "设备已删除" }} · </template
          >{{ group.workspace.path }}
        </div>

        <div
          v-show="!isCollapsed(group.workspace.id) || Boolean(query)"
          class="conv-list"
        >
          <button
            v-for="conversation in group.conversations"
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
            <span
              v-if="conversation.extraWorkspaces?.length"
              class="conv-extra"
              :title="extraTitle(conversation)"
            >+{{ conversation.extraWorkspaces.length }}</span>
          </button>
          <p v-if="group.conversations.length === 0" class="conv-empty">
            {{ query ? "没有匹配的对话" : "还没有会话" }}
          </p>
        </div>
      </section>

      <div v-if="groups.length === 0" class="workspace-empty">
        <template v-if="query">没有匹配的对话</template>
        <template v-else>
          <p>还没有工作区</p>
          <button type="button" @click="openWorkspaceDialog">新建工作区</button>
        </template>
      </div>
    </div>

    <div class="sidebar-foot">
      <div class="user-card">
        <div class="avatar" aria-hidden="true">{{ initial }}</div>
        <div class="user-meta">
          <select
            class="user-select"
            :value="state.user?.id ?? ''"
            aria-label="切换用户"
            title="切换用户"
            @change="onUserChange"
          >
            <option v-for="user in state.users" :key="user.id" :value="user.id">
              {{ user.displayName }} (@{{ user.username }})
            </option>
          </select>
          <div class="user-sub" :class="statusClass">
            <span class="status-dot"></span>
            <span>{{ statusText }}</span>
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
  padding: 14px 10px 10px;
  background: var(--bg);
  border-right: 1px solid var(--line);
  overflow: hidden;
}

.brand-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 8px;
  height: 30px;
}

.brand-name {
  font-family: var(--font-display);
  font-size: 16px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--ink);
  line-height: 1;
}

.brand-tag {
  font-family: var(--font-mono);
  font-size: 8.5px;
  font-weight: 600;
  letter-spacing: 0.1em;
  color: var(--muted);
  background: #e9e9e5;
  border-radius: 4px;
  padding: 2px 5px;
  margin-left: 1px;
}

.new-chat {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 36px;
  margin-top: 14px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  box-shadow: var(--shadow-card);
  color: var(--ink);
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  transition:
    border-color 0.15s var(--ease),
    background 0.15s var(--ease);
}

.new-chat:hover {
  border-color: var(--line-strong);
  background: #fcfcfb;
}

.new-chat-icon {
  width: 20px;
  height: 20px;
  display: grid;
  place-items: center;
  border-radius: 6px;
  color: var(--ink-soft);
}

.workspace-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 4px 4px 8px;
}

.section-label {
  color: var(--faint);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
}

.workspace-head-actions {
  display: flex;
  align-items: center;
  gap: 1px;
}

.ghost-button {
  width: 24px;
  height: 24px;
  display: grid;
  place-items: center;
  border-radius: 6px;
  color: var(--faint);
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.ghost-button:hover {
  background: rgba(20, 22, 24, 0.055);
  color: var(--ink-soft);
}

.search-box {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 8px;
  margin: 0 2px 6px;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--surface);
}

.search-box:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.1);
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

.workspace-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  margin: 0 -4px;
  padding: 0 4px 8px;
}

.workspace-group {
  margin-bottom: 6px;
}

.workspace-row {
  display: flex;
  align-items: center;
  gap: 1px;
  padding: 0 4px 0 0;
  border-radius: 8px;
}

.workspace-row:hover {
  background: rgba(20, 22, 24, 0.045);
}

.workspace-toggle {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 1;
  min-width: 0;
  height: 32px;
  padding: 0 4px 0 6px;
  border-radius: 8px;
  color: var(--ink);
  font-size: 13px;
  font-weight: 600;
  text-align: left;
}

.workspace-toggle:focus-visible {
  outline-offset: -2px;
}

.workspace-rename {
  cursor: text;
  padding-right: 6px;
}

.workspace-rename-input {
  flex: 1;
  min-width: 0;
  width: 100%;
  padding: 3px 6px;
  border: 1px solid var(--accent);
  border-radius: 6px;
  outline: 0;
  background: var(--surface);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.1);
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.35;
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
  color: var(--muted);
  flex: 0 0 auto;
}

.workspace-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-count {
  flex: 0 0 auto;
  font-size: 11px;
  font-weight: 500;
  color: var(--faint);
  font-variant-numeric: tabular-nums;
}

.ws-add {
  flex: 0 0 22px;
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: 6px;
  color: var(--faint);
  opacity: 0;
  transition:
    opacity 0.14s var(--ease),
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.workspace-row:hover .ws-add,
.workspace-row.selected .ws-add,
.ws-add:focus-visible {
  opacity: 1;
}

.ws-add:hover {
  background: rgba(20, 22, 24, 0.06);
  color: var(--ink);
}

.workspace-path {
  margin: -2px 8px 3px 27px;
  overflow: hidden;
  color: var(--faint);
  font-size: 11px;
  line-height: 1.5;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.conv-list {
  margin: 1px 0 4px 11px;
  padding: 0 0 0 8px;
  border-left: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.conv-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  height: 30px;
  padding: 0 8px;
  border-radius: 7px;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.4;
  text-align: left;
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.conv-item:hover {
  background: rgba(20, 22, 24, 0.045);
  color: var(--ink);
}

.conv-item.active {
  background: #e9eae6;
  color: var(--ink);
  font-weight: 500;
}

.conv-dot {
  display: none;
}

.conv-dot.live {
  display: block;
  width: 6px;
  height: 6px;
  flex: 0 0 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: live-pulse 1.6s ease-in-out infinite;
}

@keyframes live-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.12);
  }
  50% {
    box-shadow: 0 0 0 4px rgba(37, 99, 235, 0.22);
  }
}

.conv-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 挂了额外工作区的会话：标题后一个小徽标，hover 看具体是哪些设备/目录。 */
.conv-extra {
  flex: 0 0 auto;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
}

.conv-empty {
  padding: 6px 8px;
  color: var(--faint);
  font-size: 12px;
  line-height: 1.6;
}

.workspace-empty {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  margin: 14px 8px;
  color: var(--faint);
  font-size: 12px;
}

.workspace-empty button {
  color: var(--accent);
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.device-entry {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 2px 0 4px;
  padding: 0 10px;
  height: 32px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--ink-soft);
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  transition: background 0.14s var(--ease);
}

.device-entry:hover {
  background: rgba(20, 22, 24, 0.045);
}

.device-entry-count {
  margin-left: auto;
  color: var(--faint);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.sidebar-foot {
  margin-top: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
}

.user-card {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 4px 6px;
  min-width: 0;
}

.avatar {
  width: 28px;
  height: 28px;
  flex: 0 0 28px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: #e6e6e2;
  color: var(--ink-soft);
  font-size: 12px;
  font-weight: 600;
}

.user-meta {
  min-width: 0;
  flex: 1;
}

.user-select {
  display: block;
  width: 100%;
  margin: 0 0 1px 0;
  padding: 0 16px 0 0;
  border: 0;
  border-radius: 4px;
  outline-offset: 2px;
  appearance: none;
  -webkit-appearance: none;
  background:
    linear-gradient(45deg, transparent 50%, var(--muted) 50%) calc(100% - 9px) 55% / 4px 4px no-repeat,
    linear-gradient(135deg, var(--muted) 50%, transparent 50%) calc(100% - 5px) 55% / 4px 4px no-repeat;
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.4;
  cursor: pointer;
  text-overflow: ellipsis;
}

.user-select option {
  color: var(--ink);
  background: var(--surface);
}

.user-sub {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.4;
  white-space: nowrap;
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
    box-shadow: 18px 0 50px rgba(15, 18, 22, 0.12);
  }

  .sidebar.open {
    transform: translateX(0);
  }
}
</style>
