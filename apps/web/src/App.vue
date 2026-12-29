<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { api } from "./api/client";
import { LoaderCircle, RotateCcw, Upload, X } from "lucide-vue-next";
import AppSidebar from "./components/AppSidebar.vue";
import BrandMark from "./components/BrandMark.vue";
import ChatHeader from "./components/ChatHeader.vue";
import ChatView from "./components/ChatView.vue";
import ApprovalDialog from "./components/ApprovalDialog.vue";
import TraceDrawer from "./components/TraceDrawer.vue";
import DeviceDialog from "./components/DeviceDialog.vue";
import AuthView from "./components/AuthView.vue";
import SettingsDialog from "./components/SettingsDialog.vue";
import {
  attachFiles,
  bootstrap,
  clearNotice,
  closeDeviceDialog,
  closeSettings,
  closeSidebar,
  closeWorkspaceDialog,
  createWorkspace,
  currentConversation,
  installUrlRouting,
  localDevice,
  refreshHealth,
  state,
} from "./stores/chat";

const workspacePath = ref("");
const workspaceDeviceId = ref<string | null>(null);
const workspaceBusy = ref(false);
const workspacePathInput = ref<HTMLInputElement | null>(null);

/* v10：工作区文件夹选择器（遍历设备上的目录，替代手输路径） */
interface DirectoryListing {
  path: string;
  parent: string | null;
  home: string;
  directories: string[];
}
const browse = ref<DirectoryListing | null>(null);
const browseLoading = ref(false);
const browseError = ref("");

async function loadDirectory(dirPath?: string): Promise<void> {
  if (!workspaceDeviceId.value) return;
  browseLoading.value = true;
  browseError.value = "";
  try {
    browse.value = await api.listDeviceDirectories(workspaceDeviceId.value, dirPath);
  } catch (error) {
    // v10：失败时不能静默——把原因写进对话框的错误提示（比如设备离线 / 不支持目录浏览）。
    const message = error instanceof Error ? error.message : String(error);
    browse.value = null;
    browseError.value = message;
    state.workspaceError = `读取设备目录失败：${message}`;
  } finally {
    browseLoading.value = false;
  }
}

function openBrowser(): void {
  void loadDirectory(workspacePath.value.trim() || undefined);
}

function childPath(name: string): string {
  const base = (browse.value?.path ?? "").replace(/[\\/]+$/, "");
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base}${sep}${name}`;
}

function chooseBrowserDir(): void {
  if (!browse.value) return;
  workspacePath.value = browse.value.path;
  browse.value = null;
  browseError.value = "";
}

function closeBrowser(): void {
  browse.value = null;
  browseError.value = "";
}
const remoteDevice = computed(() => {
  const device = state.devices.find((item) => item.id === workspaceDeviceId.value);
  return device && device.kind !== "local" ? device : null;
});
/** v9：公开设备的工作区由服务端分配 <根目录>/<用户名> 子目录，不需要用户填路径。 */
const workspaceIsPublic = computed(
  () => state.devices.find((item) => item.id === workspaceDeviceId.value)?.visibility === "public",
);
let healthTimer: ReturnType<typeof setInterval> | null = null;
let stopUrlRouting: (() => void) | null = null;

/* 离线（PWA 从缓存打开）时给一句人话提示，并在网络恢复后自动重连。 */
const offline = ref(false);

function onOnline(): void {
  offline.value = false;
  if (!state.ready) void bootstrap();
}

function onOffline(): void {
  offline.value = true;
}

async function submitWorkspace(): Promise<void> {
  const pathInput = workspacePath.value.trim();
  if (!workspaceIsPublic.value && !pathInput) {
    state.workspaceError = "请输入工作区路径";
    workspacePathInput.value?.focus();
    return;
  }
  if (workspaceBusy.value) return;
  workspaceBusy.value = true;
  const ok = await createWorkspace(workspaceIsPublic.value ? "" : pathInput, workspaceDeviceId.value ?? undefined);
  workspaceBusy.value = false;
  if (ok) {
    workspacePath.value = "";
  }
}

function closeDialog(): void {
  if (workspaceBusy.value) return;
  closeWorkspaceDialog();
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  if (state.settingsOpen) closeSettings();
  else if (state.deviceDialogOpen) closeDeviceDialog();
  else if (state.workspaceDialogOpen) closeDialog();
  else if (state.sidebarOpen) closeSidebar();
}

/* ------------------------- 全窗口拖拽上传文件 ------------------------- */

const dragDepth = ref(0);
const dropOverlay = computed(
  () => dragDepth.value > 0 && state.auth === "signed-in" && state.ready,
);
/** 附件只会写进「本机设备」的工作区：拖拽遮罩的文案要和这个能力一致。 */
const dropAttachable = computed(() => {
  const workspaceId = currentConversation.value?.workspaceId ?? state.selectedWorkspaceId;
  const workspace = state.workspaces.find((item) => item.id === workspaceId);
  const device = workspace ? state.devices.find((item) => item.id === workspace.deviceId) : null;
  return device?.kind === "local";
});

function dragHasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

function onWindowDragEnter(event: DragEvent): void {
  if (!dragHasFiles(event)) return;
  dragDepth.value += 1;
}

function onWindowDragOver(event: DragEvent): void {
  if (!dragHasFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
}

function onWindowDragLeave(event: DragEvent): void {
  if (!dragHasFiles(event)) return;
  dragDepth.value = Math.max(0, dragDepth.value - 1);
}

function onWindowDrop(event: DragEvent): void {
  if (!dragHasFiles(event)) return;
  event.preventDefault();
  dragDepth.value = 0;
  if (state.auth !== "signed-in" || !state.ready) return;
  void attachFiles(Array.from(event.dataTransfer?.files ?? []));
}

watch(
  () => state.workspaceDialogOpen,
  async (open) => {
    if (!open) return;
    workspacePath.value = "";
    workspaceBusy.value = false;
    browse.value = null;
    browseError.value = "";
    workspaceDeviceId.value = localDevice.value?.id ?? state.devices[0]?.id ?? null;
    await nextTick();
    workspacePathInput.value?.focus();
  },
);

watch(
  () => [state.currentId, currentConversation.value?.title],
  () => {
    document.title = `${currentConversation.value?.title ?? "新会话"} · web-agent`;
  },
  { immediate: true },
);

onMounted(() => {
  offline.value = navigator.onLine === false;
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  window.addEventListener("keydown", onGlobalKeydown);
  window.addEventListener("dragenter", onWindowDragEnter);
  window.addEventListener("dragover", onWindowDragOver);
  window.addEventListener("dragleave", onWindowDragLeave);
  window.addEventListener("drop", onWindowDrop);
  stopUrlRouting = installUrlRouting();
  void bootstrap();
  void refreshHealth();
  healthTimer = setInterval(() => {
    void refreshHealth();
  }, 20_000);
});

onBeforeUnmount(() => {
  window.removeEventListener("online", onOnline);
  window.removeEventListener("offline", onOffline);
  window.removeEventListener("keydown", onGlobalKeydown);
  window.removeEventListener("dragenter", onWindowDragEnter);
  window.removeEventListener("dragover", onWindowDragOver);
  window.removeEventListener("dragleave", onWindowDragLeave);
  window.removeEventListener("drop", onWindowDrop);
  stopUrlRouting?.();
  if (healthTimer) clearInterval(healthTimer);
});
</script>

<template>
  <AuthView v-if="state.auth === 'signed-out'" />
  <div v-else class="app-shell">
    <template v-if="!state.bootError">
      <AppSidebar />
      <DeviceDialog />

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
          <ChatHeader />
          <ChatView />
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
        <p class="fatal-eyebrow">{{ offline ? "WEB-AGENT / 离线" : "WEB-AGENT / 无法连接" }}</p>
        <h1>{{ offline ? "当前处于离线状态" : "工作台没有连上" }}</h1>
        <p class="fatal-message">
          {{ offline ? "应用外壳已经从缓存打开，但网络暂时不可用。" : state.bootError }}
        </p>
        <p v-if="offline" class="fatal-hint">恢复网络后会自动重新连接，也可以点下面的按钮立即重试。</p>
        <p v-else class="fatal-hint">
          确认 PostgreSQL 与管理端已经启动（pnpm dev:backend），并且 .env 里配置了 DEEPSEEK_API_KEY，然后重新连接。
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

    <ApprovalDialog />
    <TraceDrawer />
    <SettingsDialog />

    <Transition name="fade">
      <div
        v-if="dropOverlay"
        class="drop-overlay"
        :class="{ blocked: !dropAttachable }"
        role="status"
        aria-live="polite"
      >
        <div class="drop-card">
          <span class="drop-icon"><Upload :size="22" /></span>
          <p class="drop-title">
            {{ dropAttachable ? "松开即可上传文件" : "当前工作区在远程设备上，不支持附件" }}
          </p>
          <p class="drop-sub">
            {{
              dropAttachable
                ? "文件会作为当前会话下一条消息的附件"
                : "附件只会写进本机设备的工作区；请改用本机工作区，或直接把文件放进该设备的工作目录"
            }}
          </p>
        </div>
      </div>
    </Transition>

    <Transition name="fade">
      <div v-if="state.workspaceDialogOpen" class="modal-backdrop" @click.self="closeDialog">
        <div v-focus-trap class="modal" role="dialog" aria-modal="true" aria-label="新建工作区">
          <div class="modal-head">
            <h2>新建工作区</h2>
            <button class="modal-close" type="button" aria-label="关闭" @click="closeDialog">
              <X :size="16" />
            </button>
          </div>
          <p class="modal-copy">
            工作区是某台设备上的一个目录。工作区名称默认取文件夹名，创建后可以在左侧栏重命名。
          </p>
          <form @submit.prevent="submitWorkspace">
            <label class="field">
              <span class="field-label">设备</span>
              <select v-model="workspaceDeviceId" class="field-select" aria-label="选择设备">
                <option v-for="device in state.devices" :key="device.id" :value="device.id">
                  {{ device.name }}{{ device.visibility === "public" ? "（公开）" : "" }}{{ device.kind === "local" ? "" : device.online ? "" : "（离线）" }}
                </option>
              </select>
              <span class="field-hint">Agent 的文件工具与 shell 都在这台设备上运行。</span>
            </label>
            <p v-if="workspaceIsPublic" class="field-hint">
              公开设备：会自动使用该设备上的「你的用户名」子目录作为工作区（首次使用时创建），不用填路径。
            </p>
            <div v-else class="field">
              <span class="field-label">工作区路径</span>
              <div class="path-row">
                <input
                  ref="workspacePathInput"
                  v-model="workspacePath"
                  type="text"
                  maxlength="500"
                  :placeholder="remoteDevice ? '例如：/data 或 /home/user/project' : '例如：D:\\code\\agent-project\\tmp'"
                  autocomplete="off"
                  spellcheck="false"
                  aria-label="工作区路径"
                />
                <button
                  class="btn ghost browse-btn"
                  type="button"
                  :disabled="browseLoading || (remoteDevice ? !remoteDevice.online : false)"
                  :title="remoteDevice && !remoteDevice.online ? '设备离线：等 Runner 上线后才能浏览目录' : '在设备上选择文件夹'"
                  @click="openBrowser"
                >
                  {{ browseLoading ? "读取中…" : "浏览…" }}
                </button>
              </div>
              <span class="field-hint">
                {{
                  remoteDevice
                    ? "填写该设备上的目录，或点「浏览…」在设备上选文件夹；离线设备要等 Runner 上线后才能执行工具。"
                    : "路径必须已存在，或点「浏览…」选文件夹；Agent 的文件工具与 shell 会在这个目录中运行。"
                }}
              </span>
            </div>
            <div v-if="browse" class="dir-browser" role="group" aria-label="选择文件夹">
              <div class="dir-head">
                <strong>选择文件夹</strong>
                <button class="dir-close" type="button" aria-label="关闭文件夹选择" @click="closeBrowser">
                  <X :size="14" />
                </button>
              </div>
              <div class="dir-path" :title="browse.path">{{ browse.path }}</div>
              <div class="dir-list">
                <button v-if="browse.parent" class="dir-item up" type="button" @click="loadDirectory(browse.parent)">
                  ⬆ 上一级
                </button>
                <button
                  v-for="entry in browse.directories"
                  :key="entry"
                  class="dir-item"
                  type="button"
                  @click="loadDirectory(childPath(entry))"
                >
                  <Folder :size="13" :stroke-width="1.75" />
                  {{ entry }}
                </button>
                <p v-if="browse.directories.length === 0" class="dir-empty">该目录下没有子文件夹</p>
              </div>
              <p v-if="browseError" class="modal-error" role="alert">{{ browseError }}</p>
              <div class="modal-actions">
                <button class="btn ghost" type="button" @click="closeBrowser">取消</button>
                <button class="btn primary" type="button" @click="chooseBrowserDir">选择这个文件夹</button>
              </div>
            </div>
            <p v-if="state.workspaceError" class="modal-error" role="alert">
              {{ state.workspaceError }}
            </p>
            <div class="modal-actions">
              <button class="btn ghost" type="button" @click="closeDialog">取消</button>
              <button
                class="btn primary"
                type="submit"
                :disabled="workspaceBusy || (!workspaceIsPublic && !workspacePath.trim())"
              >
                {{ workspaceBusy ? "创建中…" : "创建工作区" }}
              </button>
            </div>
          </form>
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
  /* 移动浏览器地址栏显隐会改视口高度：用 dvh 让整屏始终正好一屏高。 */
  height: 100dvh;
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
  background: var(--paper);
}

.fatal-card {
  width: min(100%, 500px);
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
  background: var(--ink);
  color: #fff;
  font-size: 12.5px;
  font-weight: 600;
  transition: background 0.15s var(--ease);
}

.retry-button:hover {
  background: #000;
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
  border-radius: 11px;
  background: #1c1e21;
  box-shadow: 0 14px 36px rgba(15, 18, 22, 0.24);
  color: #f5f6f7;
  font-size: 12.5px;
  line-height: 1.5;
}

.toast.tone-error {
  background: #7f2a23;
}

.toast.tone-success {
  background: #1d4d38;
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
  background: rgba(16, 18, 22, 0.34);
  backdrop-filter: blur(4px);
}

.drop-overlay {
  position: fixed;
  inset: 0;
  z-index: 95;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(16, 18, 22, 0.34);
  backdrop-filter: blur(3px);
  pointer-events: none;
}

.drop-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 30px 46px;
  border: 1.5px dashed rgba(255, 255, 255, 0.6);
  border-radius: 18px;
  background: rgba(28, 30, 33, 0.86);
  box-shadow: 0 24px 60px rgba(10, 12, 14, 0.34);
  color: #f5f6f7;
}

.drop-overlay.blocked .drop-card {
  border-color: rgba(255, 176, 164, 0.72);
}

.drop-icon {
  width: 44px;
  height: 44px;
  display: grid;
  place-items: center;
  margin-bottom: 6px;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.12);
}

.drop-title {
  margin: 0;
  font-family: var(--font-display);
  font-size: 16px;
  font-weight: 620;
  letter-spacing: -0.01em;
}

.drop-sub {
  margin: 0;
  color: rgba(255, 255, 255, 0.62);
  font-size: 12px;
}

.modal {
  width: min(100%, 480px);
  padding: 20px 20px 18px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--paper);
  box-shadow: 0 24px 70px rgba(15, 18, 22, 0.25);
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

.modal-copy {
  margin: 12px 0 0;
  color: var(--muted);
  font-size: 12.5px;
  line-height: 1.7;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 14px;
}

.field-label {
  color: var(--ink-soft);
  font-size: 12px;
  font-weight: 600;
}

.field select,
.field input {
  width: 100%;
  padding: 9px 11px;
  border: 1px solid var(--line-strong);
  border-radius: 9px;
  outline: 0;
  background: var(--paper);
  font-size: 13.5px;
  line-height: 1.5;
  transition:
    border-color 0.15s var(--ease),
    box-shadow 0.15s var(--ease);
}

.field select:focus,
.field input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
}

.field-hint {
  color: var(--faint);
  font-size: 10.5px;
  line-height: 1.6;
}

.modal-error {
  margin: 11px 0 0;
  padding: 8px 10px;
  border: 1px solid #f0d6cf;
  border-radius: 8px;
  background: #fdf5f2;
  color: #8d3c31;
  font-size: 12px;
  line-height: 1.55;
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
  background: #f5f5f3;
}

.btn.primary {
  background: var(--ink);
  color: #fff;
}

.btn.primary:hover:not(:disabled) {
  background: #000;
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.path-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.path-row input {
  flex: 1;
  min-width: 0;
}

.browse-btn {
  flex: 0 0 auto;
  height: 38px;
}

.dir-browser {
  margin: 10px 0 4px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: #fafaf8;
}

.dir-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
  font-size: 13px;
}

.dir-close {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  color: var(--muted);
}

.dir-close:hover {
  background: rgba(20, 22, 24, 0.06);
  color: var(--ink);
}

.dir-path {
  margin-bottom: 8px;
  padding: 6px 9px;
  overflow: hidden;
  border-radius: 8px;
  background: var(--surface);
  border: 1px solid var(--line);
  color: var(--ink-soft);
  font-family: var(--font-mono);
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dir-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 220px;
  overflow-y: auto;
  margin-bottom: 8px;
}

.dir-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 6px 8px;
  border-radius: 8px;
  color: var(--ink-soft);
  font-size: 13px;
  text-align: left;
}

.dir-item:hover {
  background: rgba(20, 22, 24, 0.055);
}

.dir-item.up {
  color: var(--muted);
}

.dir-empty {
  margin: 4px 2px;
  color: var(--faint);
  font-size: 12px;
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
    bottom: calc(122px + var(--safe-bottom, 0px));
  }
}
</style>
