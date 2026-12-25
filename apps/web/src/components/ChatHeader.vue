<script setup lang="ts">
import { computed } from "vue";
import { Folder, GitFork, ListTree, LoaderCircle, Menu, Monitor, Plus } from "lucide-vue-next";
import {
  currentConversation,
  deviceById,
  deviceLabel,
  enrollDevice,
  forkCurrent,
  mountableWorkspaces,
  openTrace,
  openSidebar,
  selectedWorkspace,
  setPermissionMode,
  state,
} from "../stores/chat";

const title = computed(() => currentConversation.value?.title ?? "新会话");
const permissionMode = computed(() => currentConversation.value?.permissionMode ?? "auto");

async function onPermissionChange(event: Event): Promise<void> {
  const select = event.target as HTMLSelectElement;
  const value = select.value as "full-access" | "auto" | "manual";
  await setPermissionMode(value);
}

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
        <span v-if="selectedWorkspace" class="workspace-chip" :title="selectedWorkspace.path">
          <Folder :size="12" :stroke-width="1.9" />
          {{ selectedWorkspace.name }}
        </span>
        <span
          v-for="device in devices"
          :key="device.deviceId"
          class="device-chip"
          :class="{ offline: !device.online }"
          :title="`${device.deviceName}${device.isPrimary ? '（主设备：省略 device 参数时的目标）' : ''} · ${device.workspacePath}`"
        >
          <Monitor :size="11" :stroke-width="2" />
          <span class="device-dot" aria-hidden="true"></span>
          {{ device.deviceName }}<template v-if="device.isPrimary"> · 主</template>
        </span>
        <label
          v-if="state.currentId && mountableWorkspaces.length"
          class="mount-picker"
          title="把另一台设备挂到这个会话，Agent 可以跨设备操作"
        >
          <Plus :size="12" :stroke-width="2.2" />
          <span>挂载设备</span>
          <select aria-label="挂载设备" @change="onMount">
            <option value=""></option>
            <option v-for="workspace in mountableWorkspaces" :key="workspace.id" :value="workspace.id">
              {{ deviceLabel(workspace.deviceId) }} · {{ workspace.name }}
            </option>
          </select>
        </label>
        <label
          v-if="state.currentId"
          class="permission-picker"
          title="完全访问：不审批；自动审批：安全操作自动、危险命令拒绝；手动审批：非读操作逐次确认"
        >
          <span class="picker-kind">权限</span>
          <select aria-label="选择权限模式" :value="permissionMode" @change="onPermissionChange">
            <option value="full-access">完全访问</option>
            <option value="auto">自动审批</option>
            <option value="manual">手动审批</option>
          </select>
        </label>
        <div v-if="state.currentId" class="header-actions">
          <button
            class="icon-action"
            type="button"
            title="查看执行轨迹：每一步工具调用、LLM 请求体、子智能体"
            aria-label="查看执行轨迹"
            :disabled="Boolean(state.streaming)"
            @click="openTrace()"
          >
            <ListTree :size="14" />
            <span>轨迹</span>
          </button>
          <button
            class="icon-action"
            type="button"
            title="把当前对话复制为一个新会话（分叉）"
            aria-label="分叉会话"
            :disabled="Boolean(state.streaming) || state.forking || state.messages.length === 0"
            @click="forkCurrent()"
          >
            <LoaderCircle v-if="state.forking" :size="13" class="spin" />
            <GitFork v-else :size="14" />
            <span>分叉</span>
          </button>
        </div>
      </div>
    </div>
  </header>
</template>

<style scoped>
.header-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
  flex: 0 0 auto;
}

.icon-action {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 9px;
  border-radius: 8px;
  color: var(--muted);
  font-size: 12px;
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.icon-action:hover:not(:disabled) {
  background: rgba(27, 29, 27, 0.055);
  color: var(--ink);
}

.icon-action:disabled {
  opacity: 0.45;
  cursor: default;
}

.spin {
  animation: spin 0.9s linear infinite;
}

.chat-header {
  flex: 0 0 auto;
  padding: 19px 28px 6px;
  background: var(--paper);
}

.header-inner {
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: 900px;
  margin: 0 auto;
  min-height: 34px;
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
  gap: 8px;
  flex: 1;
  min-width: 0;
}

.title {
  color: var(--ink);
  font-family: var(--font-display);
  font-size: 17px;
  font-weight: 600;
  letter-spacing: -0.012em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: min(42vw, 420px);
}

.workspace-chip,
.device-chip,
.mount-picker,
.permission-picker {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  max-width: 220px;
  padding: 3px 8px 3px 7px;
  border-radius: 999px;
  background: rgba(27, 29, 27, 0.038);
  color: var(--muted);
  font-size: 11px;
  line-height: 1.5;
  white-space: nowrap;
}

.device-chip {
  max-width: 200px;
  color: var(--ink-soft);
}

.device-chip.offline {
  color: var(--faint);
}

.device-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ok);
  box-shadow: 0 0 0 2px rgba(60, 130, 90, 0.15);
}

.device-chip.offline .device-dot {
  background: #c28a2e;
  box-shadow: none;
}

.mount-picker {
  gap: 4px;
  padding: 2px 6px 2px 7px;
  color: var(--accent);
  cursor: pointer;
  border: 1px dashed #c5d0f3;
  background: transparent;
}

.mount-picker select {
  max-width: 160px;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--accent);
  font-size: 11px;
  cursor: pointer;
}

.permission-picker {
  gap: 5px;
  padding: 2px 7px 2px 8px;
  color: var(--ink-soft);
  cursor: pointer;
}

.permission-picker .picker-kind {
  color: var(--faint);
  font-size: 10px;
}

.permission-picker select {
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--ink-soft);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

@media (max-width: 900px) {
  .chat-header {
    padding: 12px 16px 4px;
  }

  .menu-button {
    display: grid;
  }

  .title {
    font-size: 15px;
    max-width: 36vw;
  }

  .workspace-chip,
  .device-chip {
    max-width: 30vw;
  }

  .title-block {
    flex-wrap: wrap;
    row-gap: 4px;
  }
}
</style>
