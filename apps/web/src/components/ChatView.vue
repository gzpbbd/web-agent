<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import type { MessageDto } from "@web-agent/contracts";
import { ArrowDown, LoaderCircle, WifiOff } from "lucide-vue-next";
import Composer from "./Composer.vue";
import EmptyState from "./EmptyState.vue";
import MessageItem from "./MessageItem.vue";
import type { DisplayTool } from "./ToolTraceList.vue";
import {
  isBusy,
  openWorkspaceDialog,
  refreshHealth,
  selectedModel,
  selectedWorkspace,
  sendMessage,
  state,
  toToolTraces,
  type LiveTool,
} from "../stores/chat";

const scrollEl = ref<HTMLElement | null>(null);
const stickToBottom = ref(true);
let scrollScheduled = false;

function toDisplayTools(tools: LiveTool[]): DisplayTool[] {
  return tools.map((tool, index) => {
    const trace = toToolTraces([tool])[0];
    return {
      callId: tool.callId || `live-${index}`,
      name: trace?.name ?? tool.name,
      arguments: trace?.arguments,
      ok: trace?.ok ?? false,
      resultPreview: trace?.resultPreview,
      durationMs: trace?.durationMs,
      running: tool.status === "running",
    };
  });
}

const displayMessages = computed<MessageDto[]>(() => {
  const list = [...state.messages];
  const streaming = state.streaming;
  if (streaming) {
    list.push({
      id: "__streaming__",
      role: "assistant",
      content: streaming.text,
      runId: streaming.runId,
      createdAt: new Date(streaming.startedAt).toISOString(),
      usage: null,
      meta: { model: selectedModel.value?.name },
    });
  }
  return list;
});

const liveTools = computed<DisplayTool[]>(() =>
  state.streaming ? toDisplayTools(state.streaming.tools) : [],
);

const isEmpty = computed(
  () => displayMessages.value.length === 0 && !state.messagesLoading,
);

const offlineText = computed(() => {
  if (!state.serviceReachable) return "本地管理端暂时不可达，界面会在恢复后自动重新连接。";
  if (!state.engineOnline) return "Harness 引擎离线。确认 pnpm dev:backend 已启动后，可以在这里重试。";
  return "";
});

function scheduleScroll(force = false): void {
  if (force) stickToBottom.value = true;
  if (!stickToBottom.value || scrollScheduled) return;
  scrollScheduled = true;
  requestAnimationFrame(() => {
    scrollScheduled = false;
    const element = scrollEl.value;
    if (element && stickToBottom.value) {
      element.scrollTop = element.scrollHeight;
    }
  });
}

async function jumpToBottom(): Promise<void> {
  stickToBottom.value = true;
  await nextTick();
  const element = scrollEl.value;
  if (!element) return;
  element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
}

function onScroll(): void {
  const element = scrollEl.value;
  if (!element) return;
  stickToBottom.value =
    element.scrollHeight - element.scrollTop - element.clientHeight < 84;
}

function onSuggest(prompt: string): void {
  if (!state.engineOnline || isBusy.value) return;
  void sendMessage(prompt);
}

watch(
  () => [
    state.currentId,
    displayMessages.value.length,
    state.streaming?.text.length ?? 0,
    state.streaming?.tools.length ?? 0,
    state.streaming?.runId ?? "",
    state.messagesLoading,
  ],
  () => {
    if (state.messagesLoading) return;
    scheduleScroll();
  },
  { flush: "post" },
);

watch(
  () => state.currentId,
  () => {
    stickToBottom.value = true;
    void nextTick(() => scheduleScroll(true));
  },
);

watch(
  () => Boolean(state.streaming),
  (active) => {
    if (active) {
      stickToBottom.value = true;
      void nextTick(() => scheduleScroll(true));
    }
  },
);

onMounted(() => {
  void nextTick(() => scheduleScroll(true));
});
</script>

<template>
  <div class="chat-view">
    <div ref="scrollEl" class="chat-scroll" @scroll.passive="onScroll">
      <div class="chat-column">
        <Transition name="fade">
          <div v-if="offlineText" class="offline-banner" role="status">
            <WifiOff :size="14" />
            <span>{{ offlineText }}</span>
            <button type="button" @click="refreshHealth">立即重试</button>
          </div>
        </Transition>

        <div
          v-if="state.messagesLoading && displayMessages.length === 0"
          class="loading-state"
          role="status"
        >
          <LoaderCircle :size="17" class="spin" />
          正在读取对话…
        </div>

        <EmptyState
          v-else-if="isEmpty"
          :disabled="!state.engineOnline"
          :has-workspace="state.workspaces.length > 0"
          :workspace-name="selectedWorkspace?.name"
          :model-name="selectedModel?.name"
          @suggest="onSuggest"
          @create-workspace="openWorkspaceDialog"
        />

        <div v-else class="message-list">
          <MessageItem
            v-for="message in displayMessages"
            :key="message.id"
            :message="message"
            :live="message.id === '__streaming__' && Boolean(state.streaming)"
            :live-tools="message.id === '__streaming__' ? liveTools : undefined"
            :model-label="selectedModel?.name"
          />
        </div>
      </div>

      <Transition name="fade">
        <button
          v-if="!stickToBottom && displayMessages.length > 0"
          class="jump-button"
          type="button"
          aria-label="回到底部"
          title="回到底部"
          @click="jumpToBottom"
        >
          <ArrowDown :size="15" />
        </button>
      </Transition>
    </div>

    <Composer />
  </div>
</template>

<style scoped>
.chat-view {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.chat-scroll {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 10px 28px 0;
  scrollbar-gutter: stable;
}

.chat-column {
  width: 100%;
  max-width: 900px;
  min-height: 100%;
  margin: 0 auto;
  padding: 4px 0 22px;
  display: flex;
  flex-direction: column;
}

.message-list {
  padding-top: 10px;
}

.loading-state {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 60px 0;
  color: var(--muted);
  font-size: 12.5px;
}

.offline-banner {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 4px 0 12px;
  padding: 8px 11px;
  border: 1px solid #efdfc7;
  border-radius: 10px;
  background: #fdf8ef;
  color: #876023;
  font-size: 12px;
  line-height: 1.5;
}

.offline-banner button {
  margin-left: auto;
  flex: 0 0 auto;
  color: inherit;
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.offline-banner button:hover {
  color: #5f4315;
}

.jump-button {
  position: sticky;
  bottom: 14px;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  margin: -44px auto 12px;
  border: 1px solid var(--line-strong);
  border-radius: 50%;
  background: var(--surface);
  box-shadow: 0 4px 12px rgba(28, 33, 25, 0.09);
  color: var(--ink-soft);
}

.jump-button:hover {
  border-color: #c8cddd;
  color: var(--accent);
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
  .chat-scroll {
    padding: 6px 16px 0;
  }
}
</style>
