<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { LoaderCircle, RotateCcw, X } from "lucide-vue-next";
import AppSidebar from "./components/AppSidebar.vue";
import BrandMark from "./components/BrandMark.vue";
import ChatHeader from "./components/ChatHeader.vue";
import ChatView from "./components/ChatView.vue";
import StatsPanel from "./components/StatsPanel.vue";
import TracePanel from "./components/TracePanel.vue";
import {
  bootstrap,
  clearNotice,
  closeSidebar,
  currentConversation,
  deleteConversation,
  isBusy,
  refreshHealth,
  renameConversation,
  state,
} from "./stores/chat";

type DialogType = "rename" | "delete" | null;

const dialog = ref<DialogType>(null);
const renameValue = ref("");
const renameInput = ref<HTMLInputElement | null>(null);
const dialogBusy = ref(false);
let healthTimer: ReturnType<typeof setInterval> | null = null;

function openRename(): void {
  if (!currentConversation.value) return;
  renameValue.value = currentConversation.value.title;
  dialog.value = "rename";
  void nextTick(() => {
    renameInput.value?.focus();
    renameInput.value?.select();
  });
}

function openDelete(): void {
  if (!currentConversation.value || isBusy.value) return;
  dialog.value = "delete";
}

function closeDialog(): void {
  if (dialogBusy.value) return;
  dialog.value = null;
}

async function submitRename(): Promise<void> {
  const title = renameValue.value.trim();
  if (!currentConversation.value) return;
  if (!title) {
    renameInput.value?.focus();
    return;
  }
  dialogBusy.value = true;
  const ok = await renameConversation(currentConversation.value.id, title);
  dialogBusy.value = false;
  if (ok) dialog.value = null;
}

async function confirmDelete(): Promise<void> {
  if (!currentConversation.value) return;
  dialogBusy.value = true;
  const ok = await deleteConversation(currentConversation.value.id);
  dialogBusy.value = false;
  if (ok) dialog.value = null;
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  if (dialog.value) closeDialog();
  else if (state.sidebarOpen) closeSidebar();
}

watch(
  () => [state.currentId, currentConversation.value?.title],
  () => {
    document.title = `${currentConversation.value?.title ?? "新会话"} · web-agent`;
  },
  { immediate: true },
);

onMounted(() => {
  window.addEventListener("keydown", onGlobalKeydown);
  void bootstrap();
  void refreshHealth();
  healthTimer = setInterval(() => {
    void refreshHealth();
  }, 20_000);
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onGlobalKeydown);
  if (healthTimer) clearInterval(healthTimer);
});
</script>

<template>
  <div class="app-shell">
    <template v-if="!state.bootError">
      <AppSidebar />

      <Transition name="fade">
        <button
          v-if="state.sidebarOpen"
          class="sidebar-scrim"
          type="button"
          aria-label="关闭侧栏"
          tabindex="-1"
          @click="closeSidebar"
        ></button>
      </Transition>

      <main class="main-shell">
        <template v-if="state.ready">
          <ChatHeader @rename="openRename" @delete="openDelete" />
          <ChatView v-if="state.view === 'chat'" />
          <TracePanel v-else-if="state.view === 'trace'" />
          <StatsPanel v-else />
        </template>
        <div v-else class="boot-screen" role="status">
          <div class="boot-mark"><BrandMark :size="44" /></div>
          <div class="boot-line">
            <LoaderCircle :size="15" class="spin" />
            <span>正在连接工作台…</span>
          </div>
        </div>
      </main>
    </template>

    <div v-else class="fatal-screen">
      <div class="fatal-card">
        <BrandMark :size="44" />
        <p class="fatal-eyebrow">WEB-AGENT / 无法连接</p>
        <h1>工作台没有连上</h1>
        <p class="fatal-message">{{ state.bootError }}</p>
        <p class="fatal-hint">
          确认 PostgreSQL 与管理端已经启动（pnpm dev:backend），然后重新连接。
        </p>
        <button class="retry-button" type="button" @click="bootstrap">
          <RotateCcw :size="15" />
          重新连接
        </button>
      </div>
    </div>

    <Transition name="fade">
      <div
        v-if="state.notice"
        class="toast"
        :class="`tone-${state.notice.tone}`"
        role="status"
        aria-live="polite"
      >
        <span class="toast-text">{{ state.notice.message }}</span>
        <button class="toast-close" type="button" aria-label="关闭提示" @click="clearNotice">
          <X :size="13" />
        </button>
      </div>
    </Transition>

    <Transition name="fade">
      <div v-if="dialog" class="modal-backdrop" @click.self="closeDialog">
        <div
          class="modal"
          role="dialog"
          aria-modal="true"
          :aria-label="dialog === 'rename' ? '重命名对话' : '删除对话'"
        >
          <template v-if="dialog === 'rename'">
            <div class="modal-head">
              <h2>重命名对话</h2>
              <button class="modal-close" type="button" aria-label="关闭" @click="closeDialog">
                <X :size="16" />
              </button>
            </div>
            <form @submit.prevent="submitRename">
              <input
                ref="renameInput"
                v-model="renameValue"
                class="modal-input"
                type="text"
                maxlength="80"
                placeholder="给这段对话起个名字"
                aria-label="对话标题"
              />
              <div class="modal-actions">
                <button class="btn ghost" type="button" @click="closeDialog">取消</button>
                <button
                  class="btn primary"
                  type="submit"
                  :disabled="dialogBusy || !renameValue.trim()"
                >
                  {{ dialogBusy ? "保存中…" : "保存" }}
                </button>
              </div>
            </form>
          </template>

          <template v-else>
            <div class="modal-head">
              <h2>删除这个对话？</h2>
              <button class="modal-close" type="button" aria-label="关闭" @click="closeDialog">
                <X :size="16" />
              </button>
            </div>
            <p class="modal-copy">
              “{{ currentConversation?.title }}” 的消息与运行记录会一并从引擎端删除，这一步无法撤销。
            </p>
            <div class="modal-actions">
              <button class="btn ghost" type="button" @click="closeDialog">保留对话</button>
              <button class="btn danger" type="button" :disabled="dialogBusy" @click="confirmDelete">
                {{ dialogBusy ? "删除中…" : "删除对话" }}
              </button>
            </div>
          </template>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--paper);
}

.main-shell {
  flex: 1;
  min-width: 0;
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--paper);
}

.sidebar-scrim {
  display: none;
}

.boot-screen {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  color: var(--muted);
  font-size: 12.5px;
}

.boot-mark {
  width: 64px;
  height: 64px;
  display: grid;
  place-items: center;
  border: 1px solid var(--line);
  border-radius: 19px;
  background: var(--bg);
}

.boot-line {
  display: flex;
  align-items: center;
  gap: 8px;
}

.fatal-screen {
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
  padding: 24px;
  background:
    radial-gradient(80% 70% at 50% 20%, rgba(49, 94, 231, 0.055), transparent 65%),
    var(--paper);
}

.fatal-card {
  width: min(100%, 480px);
  padding: 34px 34px 30px;
  border: 1px solid var(--line);
  border-radius: 20px;
  background: var(--surface);
  box-shadow: 0 18px 50px rgba(27, 32, 24, 0.08);
}

.fatal-eyebrow {
  margin: 22px 0 10px;
  color: var(--faint);
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.12em;
}

.fatal-card h1 {
  margin: 0 0 11px;
  font-family: var(--font-display);
  font-size: 27px;
  font-weight: 640;
  letter-spacing: -0.03em;
}

.fatal-message {
  margin: 0;
  color: #8d3c31;
  font-size: 13px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}

.fatal-hint {
  margin: 10px 0 0;
  color: var(--muted);
  font-size: 12.5px;
  line-height: 1.7;
}

.retry-button {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  margin-top: 22px;
  padding: 9px 15px;
  border-radius: 10px;
  background: var(--accent);
  color: #fff;
  font-size: 12.5px;
  font-weight: 600;
  transition: background 0.15s var(--ease);
}

.retry-button:hover {
  background: var(--accent-strong);
}

.toast {
  position: fixed;
  left: 50%;
  bottom: 112px;
  z-index: 100;
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: min(90vw, 520px);
  padding: 9px 9px 9px 14px;
  transform: translateX(-50%);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 11px;
  background: #242620;
  box-shadow: 0 12px 32px rgba(20, 24, 18, 0.22);
  color: #f5f5ef;
  font-size: 12.5px;
  line-height: 1.5;
}

.toast.tone-error {
  background: #7b332b;
}

.toast.tone-success {
  background: #23483a;
}

.toast-text {
  overflow-wrap: anywhere;
}

.toast-close {
  flex: 0 0 22px;
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: 6px;
  color: rgba(255, 255, 255, 0.68);
}

.toast-close:hover {
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
}

.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background: rgba(21, 24, 19, 0.34);
  backdrop-filter: blur(3px);
}

.modal {
  width: min(100%, 440px);
  padding: 18px 18px 16px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--surface);
  box-shadow: var(--shadow-pop);
}

.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.modal-head h2 {
  margin: 0;
  font-family: var(--font-display);
  font-size: 16.5px;
  font-weight: 650;
  letter-spacing: -0.015em;
}

.modal-close {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  color: var(--muted);
}

.modal-close:hover {
  background: rgba(27, 29, 27, 0.055);
  color: var(--ink);
}

.modal-input {
  width: 100%;
  margin-top: 16px;
  padding: 10px 12px;
  border: 1px solid var(--line-strong);
  border-radius: 10px;
  outline: 0;
  background: var(--paper);
  font-size: 14px;
  line-height: 1.5;
  transition:
    border-color 0.15s var(--ease),
    box-shadow 0.15s var(--ease);
}

.modal-input:focus {
  border-color: #a9b9e8;
  box-shadow: 0 0 0 4px rgba(49, 94, 231, 0.08);
}

.modal-copy {
  margin: 12px 0 0;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.75;
  overflow-wrap: anywhere;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}

.btn {
  padding: 8px 14px;
  border-radius: 9px;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.45;
  transition:
    background 0.15s var(--ease),
    border-color 0.15s var(--ease),
    opacity 0.15s var(--ease);
}

.btn:disabled {
  opacity: 0.5;
}

.btn.ghost {
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--ink-soft);
}

.btn.ghost:hover:not(:disabled) {
  border-color: var(--line-strong);
  background: var(--bg);
}

.btn.primary {
  background: var(--accent);
  color: #fff;
}

.btn.primary:hover:not(:disabled) {
  background: var(--accent-strong);
}

.btn.danger {
  background: var(--danger);
  color: #fff;
}

.btn.danger:hover:not(:disabled) {
  background: #983128;
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 900px) {
  .sidebar-scrim {
    display: block;
    position: fixed;
    inset: 0;
    z-index: 55;
    width: 100%;
    height: 100%;
    background: rgba(20, 24, 18, 0.26);
    backdrop-filter: blur(1.5px);
    cursor: default;
  }

  .toast {
    bottom: 122px;
  }
}
</style>
