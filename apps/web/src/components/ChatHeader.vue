<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ChevronDown, Folder, GitFork, ListTree, LoaderCircle, Menu, Monitor, Plus } from "lucide-vue-next";
import {
  currentConversation,
  deviceById,
  deviceLabel,
  enrollDevice,
  forkCurrent,
  mountableWorkspaces,
  openSidebar,
  openTrace,
  selectedWorkspace,
  state,
} from "../stores/chat";

const title = computed(() => currentConversation.value?.title ?? "新会话");

/**
 * 当前会话能操作的设备。已存在的会话读 engine_thread_devices；还没发消息的新会话
 * 只显示所选工作区所在的设备（它会是主设备）。
 */
const devices = computed(() => {
  if (state.currentId) return state.threadDevices;
  const workspace = selectedWorkspace.value;
  const device = deviceById(workspace?.deviceId);
  if (!device) return [];
  return [
    {
      deviceId: device.id,
      deviceName: device.name,
      online: device.online,
      workspacePath: workspace?.path ?? "",
      isPrimary: true,
    },
  ];
});

/* 设备列表收进一个下拉面板，头部只保留一个入口，避免一排 chip 抢视觉。 */
const deviceMenuOpen = ref(false);
const deviceAnchor = ref<HTMLElement | null>(null);
const devicePopover = ref<HTMLElement | null>(null);

function onDocumentClick(event: MouseEvent): void {
  if (!deviceMenuOpen.value) return;
  const target = event.target as Node;
  if (deviceAnchor.value?.contains(target) || devicePopover.value?.contains(target)) return;
  deviceMenuOpen.value = false;
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") deviceMenuOpen.value = false;
}

onMounted(() => {
  document.addEventListener("click", onDocumentClick);
  document.addEventListener("keydown", onDocumentKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener("click", onDocumentClick);
  document.removeEventListener("keydown", onDocumentKeydown);
});

async function onMount(event: Event): Promise<void> {
  const select = event.target as HTMLSelectElement;
  const workspaceId = select.value;
  select.value = "";
  if (workspaceId) await enrollDevice(workspaceId);
}
</script>

<template>
  <header class="chat-header">
    <div class="header-inner">
      <button class="menu-button" type="button" aria-label="打开侧栏" @click="openSidebar">
        <Menu :size="19" />
      </button>

      <div class="title-block">
        <h1 class="title" :title="title">{{ title }}</h1>
        <span v-if="selectedWorkspace" class="workspace-label" :title="selectedWorkspace.path">
          <Folder :size="12" :stroke-width="1.9" />
          {{ selectedWorkspace.name }}
        </span>
      </div>

      <div v-if="devices.length" ref="deviceAnchor" class="device-anchor">
        <button
          class="header-chip"
          type="button"
          aria-label="查看本会话的设备"
          title="本会话可操作的设备（点击查看 / 挂载）"
          :aria-expanded="deviceMenuOpen"
          @click="deviceMenuOpen = !deviceMenuOpen"
        >
          <Monitor :size="14" :stroke-width="1.9" />
          <span>{{ devices.length }} 台设备</span>
          <ChevronDown :size="12" class="chip-chevron" :class="{ open: deviceMenuOpen }" />
        </button>

        <Transition name="pop">
          <div v-if="deviceMenuOpen" ref="devicePopover" class="device-popover" role="dialog" aria-label="设备">
            <p class="popover-title">本会话的设备</p>
            <ul class="device-list">
              <li v-for="device in devices" :key="device.deviceId" :class="{ offline: !device.online }">
                <span class="device-dot" aria-hidden="true"></span>
                <div class="device-text">
                  <span class="device-name">
                    {{ device.deviceName }}
                    <em v-if="device.isPrimary">主设备</em>
                  </span>
                  <span class="device-path" :title="device.workspacePath">{{ device.workspacePath }}</span>
                </div>
              </li>
            </ul>
            <label v-if="state.currentId && mountableWorkspaces.length" class="mount-row">
              <Plus :size="12" :stroke-width="2.2" />
              <span>挂载设备</span>
              <select aria-label="挂载设备" @change="onMount">
                <option value="">选择工作区…</option>
                <option v-for="workspace in mountableWorkspaces" :key="workspace.id" :value="workspace.id">
                  {{ deviceLabel(workspace.deviceId) }} · {{ workspace.name }}
                </option>
              </select>
            </label>
            <p v-else class="popover-hint">省略 device 参数时，工具在主设备上执行</p>
          </div>
        </Transition>
      </div>

      <div v-if="state.currentId" class="header-actions">
        <button
          class="icon-action"
          type="button"
          title="查看执行轨迹：每一步工具调用、LLM 请求体、子智能体"
          aria-label="查看执行轨迹"
          :disabled="Boolean(state.streaming)"
          @click="openTrace()"
        >
          <ListTree :size="16" />
        </button>
        <button
          class="icon-action"
          type="button"
          title="把当前对话复制为一个新会话（分叉）"
          aria-label="分叉会话"
          :disabled="Boolean(state.streaming) || state.forking || state.messages.length === 0"
          @click="forkCurrent()"
        >
          <LoaderCircle v-if="state.forking" :size="15" class="spin" />
          <GitFork v-else :size="16" />
        </button>
      </div>
    </div>
  </header>
</template>

<style scoped>
.chat-header {
  flex: 0 0 auto;
  padding: 10px 28px 6px;
  background: var(--paper);
}

.header-inner {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  max-width: 820px;
  margin: 0 auto;
  min-height: 36px;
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
  align-items: baseline;
  gap: 8px;
  flex: 1;
  min-width: 0;
}

.title {
  color: var(--ink);
  font-family: var(--font-display);
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: min(46vw, 460px);
}

/* 工作区名作为标题旁的弱化文字，不再是 pill。 */
.workspace-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  color: var(--faint);
  font-size: 12px;
  white-space: nowrap;
}

.workspace-label svg {
  flex: 0 0 auto;
}

.header-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  padding: 4px 8px 4px 9px;
  border-radius: 8px;
  color: var(--muted);
  font-size: 12px;
  font-weight: 500;
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.header-chip:hover,
.header-chip[aria-expanded="true"] {
  background: rgba(27, 29, 27, 0.055);
  color: var(--ink);
}

.chip-chevron {
  color: var(--faint);
  transition: transform 0.16s var(--ease);
}

.chip-chevron.open {
  transform: rotate(180deg);
}

.device-anchor {
  position: relative;
  flex: 0 0 auto;
}

.device-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 40;
  width: min(360px, 86vw);
  padding: 12px 12px 10px;
  border: 1px solid var(--line-strong);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: var(--shadow-pop);
}

.popover-title {
  margin: 0 0 8px;
  padding: 0 4px;
  color: var(--faint);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.device-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.device-list li {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 7px 8px;
  border-radius: 9px;
  background: #fafaf7;
}

.device-dot {
  flex: 0 0 7px;
  width: 7px;
  height: 7px;
  margin-top: 6px;
  border-radius: 50%;
  background: var(--ok);
  box-shadow: 0 0 0 2px rgba(60, 130, 90, 0.14);
}

.device-list li.offline .device-dot {
  background: #c28a2e;
  box-shadow: none;
}

.device-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}

.device-name {
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 600;
}

.device-name em {
  margin-left: 6px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: 10px;
  font-style: normal;
  font-weight: 500;
  vertical-align: 1px;
}

.device-path {
  overflow: hidden;
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mount-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
  padding: 6px 8px;
  border: 1px dashed #c5d0f3;
  border-radius: 9px;
  color: var(--accent);
  font-size: 12px;
  cursor: pointer;
}

.mount-row select {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  appearance: none;
  background: transparent;
  color: var(--accent);
  font: inherit;
  cursor: pointer;
}

.popover-hint {
  margin: 8px 4px 0;
  color: var(--faint);
  font-size: 11px;
}

.header-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}

.icon-action {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  color: var(--muted);
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.icon-action:hover:not(:disabled) {
  background: rgba(27, 29, 27, 0.055);
  color: var(--ink);
}

.icon-action:disabled {
  opacity: 0.4;
  cursor: default;
}

.spin {
  animation: spin 0.9s linear infinite;
}

.pop-enter-active,
.pop-leave-active {
  transition:
    opacity 0.14s var(--ease),
    transform 0.14s var(--ease);
}

.pop-enter-from,
.pop-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

@media (max-width: 900px) {
  .chat-header {
    padding: 8px 14px 4px;
  }

  .menu-button {
    display: grid;
  }

  .title {
    font-size: 15px;
    max-width: 40vw;
  }

  .workspace-label {
    display: none;
  }

  .header-chip span {
    display: none;
  }
}
</style>