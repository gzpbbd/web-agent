<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ArrowLeft, ChevronDown, Folder, Plus, X } from "lucide-vue-next";
import type { WorkspaceDto } from "@web-agent/contracts";
import {
  deviceById,
  enrollDevice,
  mountableWorkspaces,
  removeDevice,
  state,
} from "../stores/chat";

/**
 * 输入区里的「本会话的工作区」入口（已有会话时替换掉「选择工作区」+「N 台设备」两个 chip）：
 * - list 模式：列出本会话挂载的工作区（主 + 额外），在线/离线/已删除状态，额外行可移除；
 * - pick 模式：按设备分组列出可挂载的工作区（一台设备一个会话只能挂一个目录），点一下挂载。
 */
const devices = computed(() => state.threadDevices);
const primary = computed(() => devices.value.find((device) => device.isPrimary) ?? devices.value[0]);
const extraCount = computed(() => Math.max(0, devices.value.length - 1));

const open = ref(false);
const mode = ref<"list" | "pick">("list");
const anchor = ref<HTMLElement | null>(null);
const popover = ref<HTMLElement | null>(null);
/** 面板越出视口时的水平修正量（px）。 */
const popoverShift = ref(0);

/** 打开后量一下面板：窄屏上锚点靠右时会顶出屏幕，用 margin-left 推回视口内。 */
function positionPopover(): void {
  popoverShift.value = 0;
  const element = popover.value;
  if (!element) return;
  const rect = element.getBoundingClientRect();
  const viewport = document.documentElement.clientWidth;
  const margin = 8;
  let shift = 0;
  if (rect.left < margin) shift = margin - rect.left;
  else if (rect.right > viewport - margin) shift = viewport - margin - rect.right;
  if (shift !== 0) popoverShift.value = shift;
}

watch(open, (value) => {
  if (value) void nextTick(positionPopover);
  else popoverShift.value = 0;
});

interface DeviceGroup {
  deviceId: string;
  deviceName: string;
  online: boolean;
  workspaces: WorkspaceDto[];
}

const groups = computed<DeviceGroup[]>(() => {
  const map = new Map<string, DeviceGroup>();
  for (const workspace of mountableWorkspaces.value) {
    let group = map.get(workspace.deviceId);
    if (!group) {
      const device = deviceById(workspace.deviceId);
      group = {
        deviceId: workspace.deviceId,
        deviceName: device?.name ?? workspace.deviceName ?? "已删除的设备",
        online: device?.online ?? false,
        workspaces: [],
      };
      map.set(workspace.deviceId, group);
    }
    group.workspaces.push(workspace);
  }
  return [...map.values()].sort((a, b) => Number(b.online) - Number(a.online));
});

const triggerTitle = computed(() => {
  const names = devices.value.map((device) => `${device.deviceName} · ${device.workspacePath}`);
  return names.length > 0 ? `本会话的工作区：\n${names.join("\n")}` : "本会话的工作区";
});

function toggle(): void {
  open.value = !open.value;
  if (!open.value) mode.value = "list";
}

function close(): void {
  open.value = false;
  mode.value = "list";
}

function onDocumentClick(event: MouseEvent): void {
  if (!open.value) return;
  // composedPath() 在派发时就算好了：点击面板里的按钮如果触发了重渲染（节点被替换），
  // event.target 已脱离 DOM，contains 会误判成「点了外面」把面板关掉。
  const path = typeof event.composedPath === "function" ? event.composedPath() : [];
  if (anchor.value && path.includes(anchor.value)) return;
  if (popover.value && path.includes(popover.value)) return;
  close();
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape" && open.value) close();
}

onMounted(() => {
  document.addEventListener("click", onDocumentClick);
  document.addEventListener("keydown", onDocumentKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener("click", onDocumentClick);
  document.removeEventListener("keydown", onDocumentKeydown);
});

async function pick(workspaceId: string): Promise<void> {
  const ok = await enrollDevice(workspaceId);
  if (ok) mode.value = "list";
}

function remove(deviceId: string): void {
  void removeDevice(deviceId);
}
</script>

<template>
  <div ref="anchor" class="ws-menu">
    <button
      class="ws-trigger"
      type="button"
      aria-label="本会话的工作区"
      :aria-expanded="open"
      :title="triggerTitle"
      @click="toggle"
    >
      <Folder :size="14" :stroke-width="1.75" />
      <span class="ws-trigger-name">{{ primary?.workspaceName ?? "工作区" }}</span>
      <span v-if="extraCount > 0" class="ws-trigger-count">· {{ devices.length }} 个工作区</span>
      <ChevronDown :size="12" class="ws-chevron" :class="{ open }" />
    </button>

    <Transition name="pop">
      <div
        v-if="open"
        ref="popover"
        class="ws-popover"
        role="dialog"
        aria-label="本会话的工作区"
        :style="popoverShift ? { marginLeft: `${popoverShift}px` } : undefined"
      >
        <template v-if="mode === 'list'">
          <p class="pop-title">本会话的工作区</p>
          <ul class="ws-list">
            <li
              v-for="device in devices"
              :key="device.deviceId"
              class="ws-row"
              :class="{ muted: !device.online || device.revoked }"
            >
              <span
                class="ws-dot"
                :class="{ offline: !device.online || device.revoked }"
                aria-hidden="true"
              ></span>
              <div class="ws-text">
                <span class="ws-device">
                  {{ device.revoked ? "已删除的设备" : device.deviceName }}
                  <em v-if="device.isPrimary">主</em>
                  <span v-if="device.revoked" class="ws-state">已删除</span>
                  <span v-else-if="!device.online" class="ws-state offline">离线</span>
                </span>
                <span class="ws-path" :title="device.workspacePath">
                  {{ device.workspaceName }} · {{ device.workspacePath }}
                </span>
              </div>
              <button
                v-if="!device.isPrimary"
                class="ws-remove"
                type="button"
                :aria-label="`从会话移除工作区 ${device.workspaceName}`"
                :title="`从会话移除「${device.workspaceName}」`"
                @click="remove(device.deviceId)"
              >
                <X :size="13" />
              </button>
            </li>
          </ul>
          <button
            class="ws-add-row"
            type="button"
            :disabled="groups.length === 0"
            @click="mode = 'pick'"
          >
            <Plus :size="13" :stroke-width="2" />
            挂载工作区…
          </button>
          <p class="ws-hint">
            <template v-if="groups.length === 0">
              没有可挂载的工作区（同一台设备一个会话只能挂一个目录）；可先到侧栏新建工作区。
            </template>
            <template v-else>省略 device 参数时，工具在主设备上执行。</template>
          </p>
        </template>

        <template v-else>
          <button class="ws-back" type="button" @click="mode = 'list'">
            <ArrowLeft :size="13" />
            返回
          </button>
          <p class="pop-title">选择要挂载的工作区</p>
          <div v-for="group in groups" :key="group.deviceId" class="ws-group">
            <p class="ws-group-head">
              <span class="ws-dot" :class="{ offline: !group.online }" aria-hidden="true"></span>
              <span class="ws-group-name">{{ group.deviceName }}</span>
              <span class="ws-state" :class="{ offline: !group.online }">
                {{ group.online ? "在线" : "离线" }}
              </span>
            </p>
            <button
              v-for="workspace in group.workspaces"
              :key="workspace.id"
              class="ws-pick-row"
              type="button"
              :title="workspace.path"
              @click="pick(workspace.id)"
            >
              <span class="ws-pick-name">{{ workspace.name }}</span>
              <span class="ws-pick-path">{{ workspace.path }}</span>
            </button>
          </div>
          <p v-if="groups.length === 0" class="ws-hint">没有可挂载的工作区。</p>
        </template>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.ws-menu {
  position: relative;
  display: inline-flex;
  min-width: 0;
}

.ws-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  max-width: 300px;
  padding: 0 6px 0 8px;
  border-radius: 8px;
  color: var(--muted);
  font-size: 12.5px;
  transition:
    background 0.14s var(--ease),
    color 0.14s var(--ease);
}

.ws-trigger:hover,
.ws-trigger[aria-expanded="true"] {
  background: rgba(20, 22, 24, 0.055);
}

.ws-trigger-name {
  min-width: 0;
  overflow: hidden;
  color: var(--ink);
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ws-trigger-count {
  flex: 0 0 auto;
  color: var(--muted);
  font-size: 12px;
  white-space: nowrap;
}

.ws-chevron {
  flex: 0 0 auto;
  color: var(--faint);
  transition: transform 0.16s var(--ease);
}

.ws-chevron.open {
  transform: rotate(180deg);
}

.ws-popover {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 0;
  z-index: 40;
  width: min(400px, 84vw);
  max-height: min(420px, 60vh);
  padding: 10px;
  overflow-y: auto;
  border: 1px solid var(--line-strong);
  border-radius: 12px;
  background: var(--surface);
  box-shadow: var(--shadow-pop);
}

.pop-title {
  margin: 0 0 8px;
  padding: 0 4px;
  color: var(--faint);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.ws-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ws-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 7px 6px 7px 8px;
  border-radius: 8px;
}

.ws-row:hover {
  background: rgba(20, 22, 24, 0.04);
}

.ws-dot {
  flex: 0 0 7px;
  width: 7px;
  height: 7px;
  margin-top: 6px;
  border-radius: 50%;
  background: var(--ok);
  box-shadow: 0 0 0 2px rgba(23, 120, 74, 0.14);
}

.ws-dot.offline {
  background: #c28a2e;
  box-shadow: none;
}

.ws-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}

.ws-device {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 600;
}

.ws-device em {
  padding: 0 6px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: 10px;
  font-style: normal;
  font-weight: 500;
}

.ws-state {
  color: var(--ok);
  font-size: 10.5px;
  font-weight: 500;
}

.ws-state.offline {
  color: var(--warn);
}

.ws-row.muted .ws-device {
  color: var(--muted);
}

.ws-path {
  overflow: hidden;
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ws-remove {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  color: var(--faint);
  opacity: 0;
  transition:
    opacity 0.12s var(--ease),
    background 0.12s var(--ease),
    color 0.12s var(--ease);
}

.ws-row:hover .ws-remove,
.ws-remove:focus-visible {
  opacity: 1;
}

.ws-remove:hover {
  background: #fbece9;
  color: var(--danger);
}

.ws-add-row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  margin-top: 8px;
  padding: 7px 8px;
  border: 1px dashed var(--line-strong);
  border-radius: 8px;
  color: var(--accent);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.ws-add-row:hover:not(:disabled) {
  background: var(--accent-soft);
  border-color: #c5d0f3;
}

.ws-add-row:disabled {
  color: var(--faint);
  cursor: default;
}

.ws-hint {
  margin: 8px 4px 0;
  color: var(--faint);
  font-size: 11px;
  line-height: 1.5;
}

.ws-back {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin: 0 0 6px;
  padding: 4px 6px;
  border-radius: 6px;
  color: var(--muted);
  font-size: 12px;
}

.ws-back:hover {
  background: rgba(20, 22, 24, 0.055);
  color: var(--ink);
}

.ws-group {
  margin-bottom: 8px;
}

.ws-group-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 4px;
  padding: 0 4px;
  color: var(--ink-soft);
  font-size: 11.5px;
  font-weight: 600;
}

.ws-group-head .ws-dot {
  margin-top: 0;
}

.ws-group-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ws-pick-row {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  width: 100%;
  padding: 6px 8px 6px 21px;
  border-radius: 8px;
  text-align: left;
  cursor: pointer;
}

.ws-pick-row:hover {
  background: var(--accent-soft);
}

.ws-pick-name {
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 500;
}

.ws-pick-path {
  max-width: 100%;
  overflow: hidden;
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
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
  .ws-trigger-count {
    display: none;
  }
}
</style>
