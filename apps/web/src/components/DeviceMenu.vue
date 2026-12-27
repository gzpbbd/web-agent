<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ChevronDown, Monitor, Plus } from "lucide-vue-next";
import {
  deviceById,
  deviceLabel,
  enrollDevice,
  mountableWorkspaces,
  selectedWorkspace,
  state,
} from "../stores/chat";

/**
 * 输入区里的设备入口（等价于 Codex 输入框里的「环境」选择）：
 * 会话已存在时列出 engine_thread_devices（含主设备/在线状态/目录），并可挂载其它设备；
 * 新会话时只显示所选工作区所在的设备。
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

const open = ref(false);
const anchor = ref<HTMLElement | null>(null);
const popover = ref<HTMLElement | null>(null);

function onDocumentClick(event: MouseEvent): void {
  if (!open.value) return;
  const target = event.target as Node;
  if (anchor.value?.contains(target) || popover.value?.contains(target)) return;
  open.value = false;
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") open.value = false;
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
  <div v-if="devices.length" ref="anchor" class="device-menu">
    <button
      class="device-picker"
      type="button"
      aria-label="查看本会话的设备"
      title="本会话可操作的设备（点击查看 / 挂载）"
      :aria-expanded="open"
      @click="open = !open"
    >
      <Monitor :size="13" :stroke-width="1.9" />
      <span>{{ devices.length }} 台设备</span>
      <ChevronDown :size="12" class="chip-chevron" :class="{ open }" />
    </button>

    <Transition name="pop">
      <div v-if="open" ref="popover" class="device-popover" role="dialog" aria-label="设备">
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
</template>

<style scoped>
.device-menu {
  position: relative;
  flex: 0 0 auto;
  min-width: 0;
}

.device-picker {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 6px 0 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  font-size: 12.5px;
  cursor: pointer;
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.device-picker:hover,
.device-picker[aria-expanded="true"] {
  background: rgba(20, 22, 24, 0.055);
}

.device-picker span {
  color: var(--ink);
  font-weight: 500;
}

.chip-chevron {
  flex: 0 0 auto;
  color: var(--faint);
  transition: transform 0.16s var(--ease);
}

.chip-chevron.open {
  transform: rotate(180deg);
}

/* 在输入区里：向上弹出，避免超出视口底部。 */
.device-popover {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 0;
  z-index: 40;
  width: min(360px, 80vw);
  padding: 10px 10px 8px;
  border: 1px solid var(--line-strong);
  border-radius: 12px;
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
  border-radius: 8px;
  background: #fafaf8;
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

.pop-enter-active,
.pop-leave-active {
  transition:
    opacity 0.14s var(--ease),
    transform 0.14s var(--ease);
}

.pop-enter-from,
.pop-leave-to {
  opacity: 0;
  transform: translateY(4px);
}

@media (max-width: 900px) {
  .device-picker span {
    display: none;
  }
}
</style>
