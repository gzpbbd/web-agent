<script setup lang="ts">
import { computed, ref } from "vue";
import { Check, Copy, LoaderCircle, Monitor, Trash2, X } from "lucide-vue-next";
import {
  closeDeviceDialog,
  createDevice,
  deviceById,
  revokeDevice,
  state,
} from "../stores/chat";

const name = ref("");
const copiedKey = ref<string | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

const busy = computed(() => state.deviceBusy);
const pendingOnline = computed(
  () => (state.pendingDevice ? deviceById(state.pendingDevice.device.id)?.online ?? false : false),
);

const gatewayHost = `${window.location.hostname || "127.0.0.1"}:4200`;
const gatewayPort = "4200";

/** 在用户电脑 / 服务器上运行（需要 Node.js 与本仓库）。 */
function localCommand(token: string): string {
  return `pnpm --filter @web-agent/runner start -- --server ws://${gatewayHost}/runner --token ${token}`;
}

/** 把一个 Linux 容器注册为设备。 */
function dockerCommand(token: string, deviceId: string): string {
  return [
    `docker run -d --name webagent-runner-${deviceId.slice(-6)}`,
    `-e WEBAGENT_RUNNER_SERVER=ws://host.docker.internal:${gatewayPort}/runner`,
    `-e WEBAGENT_RUNNER_TOKEN=${token}`,
    `-v webagent_runner_${deviceId.slice(-6)}:/data`,
    `web-agent-runner`,
  ].join(" ");
}

async function copy(key: string, text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    copiedKey.value = key;
    if (copiedTimer) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copiedKey.value = null), 1600);
  } catch {
    // 剪贴板不可用时用户仍然可以手动选中复制。
  }
}

async function submit(): Promise<void> {
  if (await createDevice(name.value)) name.value = "";
}

function kindLabel(kind: "local" | "runner"): string {
  return kind === "local" ? "本机" : "Runner";
}

function platformLabel(platform: string | null, kind: "local" | "runner"): string {
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  if (platform === "darwin") return "macOS";
  return kind === "local" ? "引擎所在电脑" : "未知平台";
}

function lastSeen(value: string | null): string {
  if (!value) return "从未连接";
  const minutes = Math.round((Date.now() - new Date(value).getTime()) / 60_000);
  return minutes < 1 ? "刚刚在线" : `${minutes} 分钟前在线`;
}
</script>

<template>
  <Transition name="fade">
    <div v-if="state.deviceDialogOpen" class="modal-backdrop" @click.self="closeDeviceDialog">
      <div class="modal device-modal" role="dialog" aria-modal="true" aria-label="设备">
        <div class="modal-head">
          <div class="modal-title">
            <Monitor :size="16" />
            <h2>设备</h2>
          </div>
          <button class="modal-close" type="button" aria-label="关闭" @click="closeDeviceDialog">
            <X :size="16" />
          </button>
        </div>
        <p class="modal-copy">
          设备是 Agent 可以操作的一台机器：你的电脑、一台服务器，或一个 Docker 容器。添加后在目标机器上启动
          Runner，它会主动连到网关，不需要开放任何入站端口。
        </p>

        <ul class="device-list" aria-label="已注册的设备">
          <li v-for="device in state.devices" :key="device.id" class="device-row">
            <span class="device-dot" :class="{ on: device.online }" aria-hidden="true"></span>
            <div class="device-info">
              <div class="device-name-line">
                <span class="device-name">{{ device.name }}</span>
                <span class="device-kind">{{ kindLabel(device.kind) }}</span>
              </div>
              <div class="device-sub">
                {{ platformLabel(device.platform, device.kind) }}
                <template v-if="device.kind === 'runner'"> · {{ device.online ? "在线" : lastSeen(device.lastSeenAt) }}</template>
                <template v-if="device.defaultPath"> · {{ device.defaultPath }}</template>
              </div>
            </div>
            <button
              v-if="device.kind === 'runner'"
              class="device-delete"
              type="button"
              :aria-label="`删除设备 ${device.name}`"
              title="删除设备（吊销凭证）"
              @click="revokeDevice(device.id)"
            >
              <Trash2 :size="14" />
            </button>
          </li>
        </ul>

        <form class="device-add" @submit.prevent="submit">
          <input
            v-model="name"
            class="device-input"
            type="text"
            maxlength="40"
            placeholder="新设备名称，例如：我的笔记本 / 生产服务器 / docker-linux"
            aria-label="新设备名称"
          />
          <button class="btn primary" type="submit" :disabled="busy || !name.trim()">
            {{ busy ? "创建中…" : "添加设备" }}
          </button>
        </form>
        <p v-if="state.deviceError" class="modal-error" role="alert">{{ state.deviceError }}</p>

        <section v-if="state.pendingDevice" class="runner-setup">
          <div class="setup-head">
            <LoaderCircle v-if="!pendingOnline" :size="14" class="spin" />
            <Check v-else :size="14" />
            <strong>{{ state.pendingDevice.device.name }}</strong>
            <span class="setup-status">
              {{ pendingOnline ? "已上线，可以在工作区里选择这台设备了" : "等待设备上线…" }}
            </span>
          </div>
          <p class="setup-copy">
            在目标机器上运行下面任一命令。凭证只显示这一次，关闭后不再展示；Runner 上线后这里会自动变成已上线。
          </p>

          <div class="command-block">
            <div class="command-head">
              <span>电脑 / 服务器（已安装 Node.js ≥ 24 和本仓库）</span>
              <button class="copy-button" type="button" @click="copy('local', localCommand(state.pendingDevice.token))">
                <Check v-if="copiedKey === 'local'" :size="13" />
                <Copy v-else :size="13" />
                {{ copiedKey === "local" ? "已复制" : "复制" }}
              </button>
            </div>
            <pre>{{ localCommand(state.pendingDevice.token) }}</pre>
          </div>

          <div class="command-block">
            <div class="command-head">
              <span>Docker 容器（Linux）</span>
              <button class="copy-button" type="button" @click="copy('docker', dockerCommand(state.pendingDevice.token, state.pendingDevice.device.id))">
                <Check v-if="copiedKey === 'docker'" :size="13" />
                <Copy v-else :size="13" />
                {{ copiedKey === "docker" ? "已复制" : "复制" }}
              </button>
            </div>
            <pre>{{ dockerCommand(state.pendingDevice.token, state.pendingDevice.device.id) }}</pre>
            <span class="command-hint">首次使用先在仓库根目录构建镜像：docker build -t web-agent-runner -f apps/runner/Dockerfile .</span>
          </div>
        </section>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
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
  width: min(100%, 560px);
  max-height: calc(100vh - 36px);
  overflow: auto;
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

.modal-title {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--ink);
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

.device-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 14px 0 0;
  padding: 0;
  list-style: none;
}

.device-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: #fafaf7;
}

.device-dot {
  width: 8px;
  height: 8px;
  flex: 0 0 8px;
  border-radius: 50%;
  background: #c6c8be;
}

.device-dot.on {
  background: var(--ok);
  box-shadow: 0 0 0 3px rgba(60, 130, 90, 0.14);
}

.device-info {
  flex: 1;
  min-width: 0;
}

.device-name-line {
  display: flex;
  align-items: center;
  gap: 7px;
}

.device-name {
  color: var(--ink);
  font-size: 13px;
  font-weight: 600;
}

.device-kind {
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(27, 29, 27, 0.05);
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.04em;
}

.device-sub {
  margin-top: 1px;
  overflow: hidden;
  color: var(--faint);
  font-size: 10.5px;
  line-height: 1.5;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.device-delete {
  width: 28px;
  height: 28px;
  flex: 0 0 28px;
  display: grid;
  place-items: center;
  border-radius: 7px;
  color: var(--faint);
}

.device-delete:hover {
  background: #fbece9;
  color: var(--danger);
}

.device-add {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}

.device-input {
  flex: 1;
  min-width: 0;
  padding: 9px 11px;
  border: 1px solid var(--line-strong);
  border-radius: 9px;
  outline: 0;
  background: var(--paper);
  font-size: 13px;
}

.device-input:focus {
  border-color: #a9b9e8;
  box-shadow: 0 0 0 4px rgba(49, 94, 231, 0.08);
}

.btn {
  padding: 8px 14px;
  border-radius: 9px;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.45;
}

.btn:disabled {
  opacity: 0.5;
}

.btn.primary {
  background: var(--accent);
  color: #fff;
}

.btn.primary:hover:not(:disabled) {
  background: var(--accent-strong);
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
}

.runner-setup {
  margin-top: 14px;
  padding: 12px;
  border: 1px solid #cdd9fb;
  border-radius: 12px;
  background: #f6f8ff;
}

.setup-head {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--ink);
  font-size: 13px;
}

.setup-status {
  color: var(--muted);
  font-size: 12px;
}

.setup-copy {
  margin: 6px 0 0;
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.65;
}

.command-block {
  margin-top: 9px;
}

.command-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 4px;
  color: var(--ink-soft);
  font-size: 11px;
  font-weight: 600;
}

.copy-button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface);
  color: var(--ink-soft);
  font-size: 10.5px;
  font-weight: 600;
}

.copy-button:hover {
  border-color: var(--line-strong);
}

.command-block pre {
  margin: 0;
  padding: 8px 10px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: var(--ink-soft);
  font-family: var(--font-mono);
  font-size: 10.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: all;
}

.command-hint {
  display: block;
  margin-top: 4px;
  color: var(--faint);
  font-size: 10px;
  line-height: 1.5;
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
