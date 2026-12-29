<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import {
  AlertCircle,
  ArrowUp,
  Folder,
  LoaderCircle,
  Paperclip,
  Shield,
  Square,
  X,
} from "lucide-vue-next";
import {
  attachFiles,
  cancelCurrentRun,
  choosePermissionMode,
  currentConversation,
  dismissRunError,
  hasDraftContent,
  isBusy,
  openWorkspaceDialog,
  selectModel,
  selectWorkspace,
  selectedModel,
  selectedWorkspace,
  sendMessage,
  removeAttachment,
  state,
} from "../stores/chat";
import WorkspaceMenu from "./WorkspaceMenu.vue";
import AppSelect, { type SelectOption } from "./AppSelect.vue";
import type { PermissionMode } from "@web-agent/contracts";
import type { AttachmentDto } from "@web-agent/contracts";

const draft = ref("");
const focused = ref(false);
const stopping = ref(false);
const textarea = ref<HTMLTextAreaElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const dragging = ref(false);

const canChat = computed(
  () => state.engineOnline && Boolean(selectedWorkspace.value) && Boolean(selectedModel.value),
);

/** v10：附件目前只会写进「本机设备」的工作区；用私有/公开 runner 时先禁用并说明原因。 */
const canAttach = computed(() => {
  const workspaceId = currentConversation.value?.workspaceId ?? state.selectedWorkspaceId;
  const workspace = state.workspaces.find((item) => item.id === workspaceId);
  const device = workspace ? state.devices.find((item) => item.id === workspace.deviceId) : null;
  return device?.kind === "local";
});
const attachTitle = computed(() =>
  canAttach.value
    ? state.currentId
      ? "上传文件（随下一条消息发送给 Agent）"
      : "上传文件（会先创建会话）"
    : "暂不支持远程设备：附件只会写进本机设备的工作区，请改用本机工作区",
);

const placeholder = computed(() => {
  if (!state.serviceReachable) return "管理端不可达，正在等待服务…";
  if (!state.engineOnline) return "Harness 引擎离线，暂时无法发送消息";
  if (state.workspaces.length === 0) return "先新建一个工作区，再开始对话…";
  if (!selectedModel.value) return "还没有可用的模型配置";
  return "给 web-agent 发送消息…";
});

const modelTitle = computed(() => {
  const model = selectedModel.value;
  if (!model) return "还没有选择模型";
  return `${model.name} · ${model.model} · ${model.baseUrl}`;
});

/*
 * 权限模式在输入区里，和 Codex 的底部模式选择一致：已有会话改的是会话设置，
 * 新会话先用草稿值（创建会话时随请求提交）。
 */
const permissionMode = computed<PermissionMode>(
  () => currentConversation.value?.permissionMode ?? state.draftPermissionMode,
);

const permissionTitle = computed(() => {
  const what = "完全访问：不审批；自动审批：安全操作自动、危险命令拒绝；手动审批：非读操作逐次确认";
  return state.currentId ? what : `新会话的权限模式（创建会话时生效）。${what}`;
});

function onPermissionPick(value: string): void {
  void choosePermissionMode(value as PermissionMode);
}

const workspaceOptions = computed<SelectOption[]>(() => [
  ...(state.workspaces.length === 0
    ? [{ value: "", label: "选择工作区", disabled: true }]
    : state.workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name }))),
  { value: "__new__", label: "＋ 新建工作区…" },
]);

const permissionOptions: SelectOption[] = [
  { value: "auto", label: "自动审批", description: "只读与工作区内的读写自动执行；危险命令直接拒绝" },
  { value: "manual", label: "手动审批", description: "除只读工具外，每次工具调用都先让你确认" },
  { value: "full-access", label: "完全访问", description: "不询问，直接执行所有工具（含写文件、shell）" },
];

const modelOptions = computed<SelectOption[]>(() =>
  state.models.length === 0
    ? [{ value: "", label: "未配置模型", disabled: true }]
    : state.models.map((model) => ({ value: model.id, label: model.name })),
);

const footerSummary = computed(() => {
  const turns = state.messages.filter((message) => message.role === "user").length;
  if (turns === 0) return "";
  const tokens = state.messages.reduce(
    (sum, message) => sum + (message.usage?.totalTokens ?? 0),
    0,
  );
  return `${turns} 轮 · ${tokens.toLocaleString("en-US")} tokens`;
});

const canSend = computed(
  () => (draft.value.trim().length > 0 || hasDraftContent.value) && !isBusy.value && canChat.value,
);

function pickFiles(): void {
  if (isBusy.value || state.uploading) return;
  fileInput.value?.click();
}

function onFilesPicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  return attachFiles(files);
}

function onDrop(event: DragEvent): Promise<void> {
  dragging.value = false;
  const files = Array.from(event.dataTransfer?.files ?? []);
  return attachFiles(files);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function attachmentIcon(file: AttachmentDto): string {
  const type = file.mimeType ?? "";
  if (type.startsWith("image/")) return "IMG";
  if (type.includes("pdf")) return "PDF";
  if (type.includes("text") || /\.(md|txt|json|ts|js|vue|py|csv|log)$/i.test(file.filename)) return "TXT";
  return "FILE";
}

function resize(): void {
  const element = textarea.value;
  if (!element) return;
  element.style.height = "auto";
  const next = Math.min(Math.max(element.scrollHeight, 26), 220);
  element.style.height = `${next}px`;
  element.style.overflowY = element.scrollHeight > 220 ? "auto" : "hidden";
}

function focusInput(): void {
  textarea.value?.focus();
}

async function submit(): Promise<void> {
  const text = draft.value.trim();
  if ((!text && !hasDraftContent.value) || isBusy.value || !canChat.value) return;
  const ok = await sendMessage(text);
  if (ok && (draft.value.trim() === text || !text)) {
    draft.value = "";
    await nextTick();
    resize();
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== "Enter" || event.shiftKey) return;
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void submit();
}

async function stop(): Promise<void> {
  if (stopping.value) return;
  stopping.value = true;
  await cancelCurrentRun();
}

function onWorkspacePick(value: string): void {
  if (value === "__new__") {
    openWorkspaceDialog();
    return;
  }
  if (!value) return;
  selectWorkspace(value);
}

function onModelPick(value: string): void {
  if (value) selectModel(value);
}

watch(draft, () => {
  void nextTick(resize);
});

watch(
  () => state.currentId,
  () => {
    draft.value = "";
    stopping.value = false;
    void nextTick(() => {
      resize();
      if (state.currentId === null) focusInput();
    });
  },
);

watch(
  () => state.focusTick,
  () => {
    void nextTick(focusInput);
  },
);

watch(
  () => state.streaming,
  (value) => {
    if (!value) stopping.value = false;
  },
);

onMounted(() => {
  resize();
  if (!state.currentId) focusInput();
});

defineExpose({ focusInput });
</script>

<template>
  <div class="composer-zone">
    <div class="composer-wrap">
      <div v-if="state.reconnecting && state.streaming" class="reconnect-hint" role="status">
        <LoaderCircle :size="12" class="spin" />
        连接中断，正在重连并恢复本次回复…
      </div>

      <div v-if="state.runError" class="run-error" role="alert">
        <AlertCircle :size="15" class="run-error-icon" />
        <span class="run-error-text">{{ state.runError }}</span>
        <button
          class="run-error-close"
          type="button"
          aria-label="关闭错误提示"
          @click="dismissRunError"
        >
          <X :size="13" />
        </button>
      </div>

      <form
        class="composer"
        :class="{ focused, active: Boolean(state.streaming), dragging }"
        @submit.prevent="submit"
        @dragover.prevent="dragging = true"
        @dragleave="dragging = false"
        @drop.prevent="onDrop"
      >
        <div v-if="state.pendingAttachments.length" class="attachment-row">
          <span
            v-for="file in state.pendingAttachments"
            :key="file.id"
            class="attachment-chip"
            :title="`${file.filename} · ${formatSize(file.sizeBytes)}\n${file.path}`"
          >
            <span class="attachment-kind">{{ attachmentIcon(file) }}</span>
            <span class="attachment-name">{{ file.filename }}</span>
            <span class="attachment-size">{{ formatSize(file.sizeBytes) }}</span>
            <button
              class="attachment-remove"
              type="button"
              aria-label="移除附件"
              :disabled="state.uploading || isBusy"
              @click="removeAttachment(file.id)"
            >
              <X :size="12" />
            </button>
          </span>
        </div>
        <textarea
          ref="textarea"
          v-model="draft"
          rows="1"
          :placeholder="placeholder"
          :disabled="!canChat"
          aria-label="输入消息"
          autocapitalize="off"
          autocomplete="off"
          spellcheck="false"
          @input="resize"
          @focus="focused = true"
          @blur="focused = false"
          @keydown="onKeydown"
        ></textarea>

        <input
          ref="fileInput"
          class="file-input"
          type="file"
          multiple
          aria-hidden="true"
          tabindex="-1"
          @change="onFilesPicked"
        />

        <div class="composer-toolbar">
          <!-- 桌面端：附件 / 工作区 / 权限 ……（靠右）模型 / 发送；窄屏：一行可横滑的胶囊 chip + 右侧固定发送（参考 DeepSeek 移动端）。 -->
          <div class="composer-tools">
            <button
              class="attach-button"
              type="button"
              :title="attachTitle"
              aria-label="上传文件"
              :disabled="!canChat || isBusy || state.uploading || !canAttach"
              @click="pickFiles"
            >
              <LoaderCircle v-if="state.uploading" :size="13" class="spin" />
              <Paperclip v-else :size="14" />
            </button>

            <!-- 已有会话：显示本会话挂载的工作区（主 + 可挂载 / 移除）；新会话：选主工作区 -->
            <WorkspaceMenu v-if="state.currentId" />
            <AppSelect
              v-else
              label="选择工作区"
              title="选择工作区（新会话的主工作区）"
              :model-value="state.selectedWorkspaceId ?? ''"
              :options="workspaceOptions"
              placeholder="选择工作区"
              :disabled="isBusy"
              @update:model-value="onWorkspacePick"
            >
              <template #lead>
                <Folder :size="14" :stroke-width="1.75" />
              </template>
            </AppSelect>

            <div class="toolbar-permission">
              <AppSelect
                label="选择权限模式"
                :title="permissionTitle"
                :model-value="permissionMode"
                :options="permissionOptions"
                :disabled="isBusy"
                :tone="permissionMode === 'full-access' ? 'warn' : permissionMode === 'manual' ? 'accent' : null"
                @update:model-value="onPermissionPick"
              >
                <template #lead>
                  <Shield :size="14" :stroke-width="1.75" />
                </template>
              </AppSelect>
            </div>

            <div class="toolbar-model">
              <AppSelect
                label="选择模型"
                align="right"
                :title="modelTitle"
                :model-value="state.selectedModelId ?? ''"
                :options="modelOptions"
                placeholder="未配置模型"
                :disabled="isBusy || state.models.length === 0"
                @update:model-value="onModelPick"
              >
                <template #lead>
                  <span class="model-dot" :class="{ offline: !state.engineOnline }"></span>
                </template>
              </AppSelect>
            </div>
          </div>

          <button
            v-if="state.streaming && state.streaming.runId"
            type="button"
            class="send-button stop"
            aria-label="停止生成"
            title="停止生成"
            @click="stop"
          >
            <LoaderCircle v-if="stopping" :size="16" class="spin" />
            <Square v-else :size="12" fill="currentColor" :stroke-width="1" />
          </button>
          <button
            v-else-if="state.streaming"
            type="button"
            class="send-button"
            aria-label="正在创建回复"
            disabled
          >
            <LoaderCircle :size="17" class="spin" />
          </button>
          <button
            v-else
            type="submit"
            class="send-button"
            :disabled="!canSend"
            :aria-label="hasDraftContent && !draft.trim() ? '发送附件' : '发送消息'"
            :title="hasDraftContent && !draft.trim() ? '发送附件' : '发送'"
          >
            <ArrowUp :size="18" :stroke-width="2.2" />
          </button>
        </div>
      </form>

      <div class="composer-foot">
        <span class="foot-hint">Enter 发送 · Shift + Enter 换行 · 可拖入文件</span>
        <span v-if="footerSummary" class="foot-summary">{{ footerSummary }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.composer-zone {
  flex: 0 0 auto;
  padding: 0 24px 12px;
  background: linear-gradient(to bottom, rgba(255, 255, 255, 0), var(--paper) 24%);
}

.composer-wrap {
  width: 100%;
  max-width: 760px;
  margin: 0 auto;
}

.composer {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 12px 10px 8px 14px;
  border: 1px solid var(--line-strong);
  border-radius: 16px;
  background: var(--surface);
  box-shadow:
    0 6px 24px rgba(15, 18, 22, 0.06),
    0 1px 2px rgba(15, 18, 22, 0.04);
  transition:
    border-color 0.16s var(--ease),
    box-shadow 0.16s var(--ease);
}

.composer.focused {
  border-color: #c3cfea;
  box-shadow:
    0 8px 28px rgba(15, 18, 22, 0.08),
    0 0 0 3px rgba(37, 99, 235, 0.07);
}

.composer.dragging {
  border-color: var(--accent);
  border-style: dashed;
}

.composer textarea {
  display: block;
  width: 100%;
  min-height: 26px;
  max-height: 220px;
  padding: 0 2px;
  border: 0;
  outline: 0;
  resize: none;
  background: transparent;
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 14.5px;
  line-height: 1.6;
}

.composer textarea::placeholder {
  color: var(--faint);
}

.composer textarea:disabled {
  cursor: not-allowed;
}

.composer-toolbar {
  display: flex;
  align-items: center;
  gap: 2px;
  min-height: 32px;
  margin-top: 2px;
}

.composer-tools {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 1 1 auto;
  min-width: 0;
}

/* 桌面端把模型选择推到右边、紧挨发送按钮；权限的 wrapper 透明（不改变布局）。 */
.toolbar-model {
  display: flex;
  align-items: center;
  margin-left: auto;
  min-width: 0;
}

.toolbar-permission {
  display: contents;
}

.file-input {
  display: none;
}

.attach-button {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.attach-button:hover:not(:disabled) {
  background: rgba(20, 22, 24, 0.055);
  color: var(--ink);
}

.attach-button:disabled {
  opacity: 0.45;
  cursor: default;
}

.model-dot {
  width: 6px;
  height: 6px;
  flex: 0 0 6px;
  border-radius: 50%;
  background: var(--ok);
}

.model-dot.offline {
  background: var(--faint);
}

.send-button {
  flex: 0 0 32px;
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--ink);
  color: #fff;
  transition:
    background 0.15s var(--ease),
    transform 0.15s var(--ease),
    color 0.15s var(--ease);
}

.send-button:hover:not(:disabled) {
  background: #000;
  transform: translateY(-1px);
}

.send-button:disabled {
  background: #e7e7e3;
  color: #a8acb3;
  transform: none;
}

.send-button.stop {
  background: var(--ink);
  color: #fff;
}

.send-button.stop:hover {
  background: #000;
}

.attachment-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 0 2px 8px;
}

.attachment-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 260px;
  padding: 4px 5px 4px 6px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: #fafaf8;
  font-size: 11.5px;
  color: var(--ink-soft);
}

.attachment-kind {
  flex: 0 0 auto;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.04em;
}

.attachment-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attachment-size {
  flex: 0 0 auto;
  color: var(--faint);
  font-size: 10.5px;
}

.attachment-remove {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  color: var(--muted);
}

.attachment-remove:hover:not(:disabled) {
  background: #fbecea;
  color: var(--danger);
}

.reconnect-hint {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 8px 4px;
  color: var(--warn);
  font-size: 11.5px;
}

.run-error {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 10px;
  padding: 9px 10px 9px 11px;
  border: 1px solid #f0d6cf;
  border-radius: 10px;
  background: #fdf5f2;
  color: #8d3c31;
  font-size: 12.5px;
  line-height: 1.55;
}

.run-error-icon {
  flex: 0 0 auto;
  margin-top: 2px;
}

.run-error-text {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.run-error-close {
  width: 22px;
  height: 22px;
  flex: 0 0 22px;
  display: grid;
  place-items: center;
  border-radius: 6px;
  color: #a76a60;
}

.run-error-close:hover {
  background: rgba(182, 64, 53, 0.08);
  color: var(--danger);
}

.composer-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 20px;
  padding: 6px 6px 0;
  color: var(--faint);
  font-size: 10.5px;
  line-height: 1.5;
}

.foot-summary {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.01em;
  white-space: nowrap;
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
  .composer-zone {
    padding: 0 14px calc(10px + var(--safe-bottom, 0px));
  }

  .composer {
    padding: 10px 8px 8px 12px;
    border-radius: 14px;
  }
}

@media (max-width: 720px) {
  .composer-zone {
    padding: 0 12px calc(8px + var(--safe-bottom, 0px));
  }

  .composer textarea {
    font-size: 16px;
    line-height: 1.5;
  }

  /* 一行：可横滑的胶囊 chip + 固定在右侧的发送按钮。 */
  .composer-toolbar {
    gap: 4px;
    margin-top: 6px;
  }

  /* v10：不横向滚动（overflow 会把向上弹出的下拉菜单裁掉）；放不下时自动换行，权限也始终可见。 */
  .composer-tools {
    flex-wrap: wrap;
    row-gap: 6px;
    column-gap: 4px;
    padding: 2px 0;
  }

  /* 手机上一行放不下 4 个 chip：视觉顺序 附件 → 工作区 → 模型 → 权限（最不常改的权限横滑才看到）。 */
  .toolbar-model {
    order: 1;
    flex: 0 0 auto;
    margin-left: 0;
  }

  .toolbar-permission {
    display: flex;
    order: 2;
    flex: 0 0 auto;
  }

  .composer-tools :deep(.app-select),
  .composer-tools :deep(.ws-menu) {
    flex: 0 0 auto;
  }

  .composer-tools :deep(.app-select-trigger),
  .composer-tools :deep(.ws-trigger) {
    height: 36px;
    max-width: none;
    padding: 0 8px;
    gap: 4px;
    border-radius: 999px;
    background: var(--bubble);
    color: var(--ink-soft);
    font-size: 12.5px;
  }

  .composer-tools :deep(.app-select-trigger:hover:not(:disabled)),
  .composer-tools :deep(.app-select.open .app-select-trigger),
  .composer-tools :deep(.ws-trigger:hover),
  .composer-tools :deep(.ws-trigger[aria-expanded="true"]) {
    background: #e7e9ed;
  }

  .composer-tools :deep(.app-select-value),
  .composer-tools :deep(.ws-trigger-name) {
    max-width: 96px;
  }

  .composer-tools :deep(.ws-trigger-count) {
    display: none;
  }

  .attach-button {
    flex: 0 0 40px;
    width: 40px;
    height: 40px;
    border-radius: 50%;
    background: var(--bubble);
    color: var(--ink-soft);
  }

  .send-button {
    flex: 0 0 44px;
    width: 44px;
    height: 44px;
  }

  .attachment-remove {
    width: 28px;
    height: 28px;
  }

  .run-error-close {
    width: 32px;
    height: 32px;
    flex: 0 0 32px;
  }

  /* 手机上不显示 token 汇总那行，减少输入区下方噪音。 */
  .composer-foot {
    display: none;
  }
}

@media (max-width: 520px) {
  .foot-hint {
    display: none;
  }

  .composer-foot {
    justify-content: flex-end;
  }
}
</style>
