<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import type { MessageDto, ToolTrace } from "@web-agent/contracts";
import { ArrowDown, LoaderCircle, WifiOff } from "lucide-vue-next";
import Composer from "./Composer.vue";
import QuestionComposer from "./QuestionComposer.vue";
import MessageItem from "./MessageItem.vue";
import PlanPanel from "./PlanPanel.vue";
import SchedulePanel from "./SchedulePanel.vue";
import type { AssistantStepView, DisplayTool } from "./ToolTraceList.vue";
import {
  currentQuestion,
  deviceLabel,
  openSettings,
  openWorkspaceDialog,
  refreshHealth,
  selectedModel,
  state,
  toToolTraces,
  type LiveTool,
  type StreamingStep,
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
      deviceName: deviceLabel(tool.deviceId),
    };
  });
}

export type DisplayEntry =
  | { kind: "user"; key: string; message: MessageDto }
  | {
      kind: "assistant";
      key: string;
      /** Final message of the turn (usage / meta / stopReason); synthetic while live. */
      message: MessageDto;
      steps: AssistantStepView[];
      live: boolean;
    };

function liveSteps(steps: StreamingStep[]): AssistantStepView[] {
  return steps.map((step) => ({ text: step.text, tools: toDisplayTools(step.tools) }));
}

/** Tool traces by callId; step meta wins, the run's final message meta is the fallback (older rows). */
function collectTraces(messages: MessageDto[]): Map<string, ToolTrace> {
  const map = new Map<string, ToolTrace>();
  for (const message of messages) {
    for (const trace of message.meta?.tools ?? []) map.set(trace.callId, trace);
  }
  return map;
}

function stepView(message: MessageDto, traces: Map<string, ToolTrace>): AssistantStepView {
  const tools: DisplayTool[] = (message.toolCalls ?? []).map((call) => {
    const trace = message.meta?.tools?.find((item) => item.callId === call.id) ?? traces.get(call.id);
    return {
      callId: call.id,
      name: call.name,
      arguments: trace?.arguments ?? call.arguments,
      ok: trace?.ok ?? true,
      resultPreview: trace?.resultPreview,
      durationMs: trace?.durationMs,
      running: false,
      deviceName: deviceLabel(trace?.deviceId),
    };
  });
  return { text: message.content ?? "", tools, reasoning: message.meta?.reasoning };
}

/**
 * The transcript is a sequence of user messages and assistant turns. A turn
 * groups consecutive assistant rows of one run in ordinal order: every step
 * keeps its own narration + tool calls, so the UI reads text → tools → text …
 * exactly like the agent produced it.
 */
const displayEntries = computed<DisplayEntry[]>(() => {
  const messages = state.messages;
  const traces = collectTraces(messages);
  const entries: DisplayEntry[] = [];
  let turn: MessageDto[] = [];
  const flushTurn = (): void => {
    if (turn.length === 0) return;
    entries.push({
      kind: "assistant",
      key: `assistant-${turn[0]!.id}`,
      message: turn[turn.length - 1]!,
      steps: turn.map((message) => stepView(message, traces)),
      live: false,
    });
    turn = [];
  };
  for (const message of messages) {
    if (message.role === "assistant") {
      turn.push(message);
      continue;
    }
    flushTurn();
    if (message.role === "user") entries.push({ kind: "user", key: message.id, message });
  }
  flushTurn();

  const streaming = state.streaming;
  if (streaming) {
    entries.push({
      kind: "assistant",
      key: "__streaming__",
      message: {
        id: "__streaming__",
        ordinal: 0,
        role: "assistant",
        content: "",
        runId: streaming.runId,
        createdAt: new Date(streaming.startedAt).toISOString(),
        usage: null,
        meta: { model: selectedModel.value?.name },
      },
      steps: liveSteps(streaming.steps),
      live: true,
    });
  }
  return entries;
});

const streamingProgress = computed(() => {
  const steps = state.streaming?.steps ?? [];
  return steps.reduce((total, step) => total + step.text.length + step.tools.length, 0);
});

// 首页 = 纯输入框的新会话入口：不显示大标题、示例卡片，也不自动打开旧会话。
const showHome = computed(
  () =>
    !state.currentId &&
    state.messages.length === 0 &&
    !state.messagesLoading &&
    !state.streaming,
);

const offlineText = computed(() => {
  if (!state.serviceReachable) return "本地管理端暂时不可达，界面会在恢复后自动重新连接。";
  if (!state.engineOnline) return "Harness 引擎离线。确认 pnpm dev:backend 已启动后，可以在这里重试。";
  return "";
});

/** 新账号还没有任何配置时，在首页引导一步（比禁用输入框更明确）。 */
const needsModel = computed(() => showHome.value && state.models.length === 0);
const needsWorkspace = computed(
  () => showHome.value && state.models.length > 0 && state.workspaces.length === 0,
);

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

watch(
  () => [
    state.currentId,
    displayEntries.value.length,
    streamingProgress.value,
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
  <div class="chat-view" :class="{ 'is-home': showHome }">
    <div v-if="!showHome" ref="scrollEl" class="chat-scroll" @scroll.passive="onScroll">
      <div class="chat-column">
        <SchedulePanel />
        <Transition name="fade">
          <div v-if="offlineText" class="offline-banner" role="status">
            <WifiOff :size="14" />
            <span>{{ offlineText }}</span>
            <button type="button" @click="refreshHealth">立即重试</button>
          </div>
        </Transition>

        <div
          v-if="state.messagesLoading && displayEntries.length === 0"
          class="loading-state"
          role="status"
        >
          <LoaderCircle :size="17" class="spin" />
          正在读取对话…
        </div>

        <div v-else class="message-list">
          <MessageItem
            v-for="(entry, index) in displayEntries"
            :key="entry.key"
            :message="entry.message"
            :steps="entry.kind === 'assistant' ? entry.steps : undefined"
            :live="entry.kind === 'assistant' && entry.live"
            :model-label="selectedModel?.name"
            :is-last="index === displayEntries.length - 1"
          />
        </div>
      </div>

      <Transition name="fade">
        <button
          v-if="!stickToBottom && displayEntries.length > 0"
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

    <div v-if="needsModel" class="onboarding" role="status">
      <div class="onboarding-copy">
        <strong>还没有模型配置</strong>
        <span>到「设置 → 模型」添加一个 OpenAI 兼容模型（Base URL + API Key）后就能开始对话。</span>
      </div>
      <button class="onboarding-action" type="button" @click="openSettings('models')">
        去添加模型
      </button>
    </div>
    <div v-else-if="needsWorkspace" class="onboarding" role="status">
      <div class="onboarding-copy">
        <strong>还没有工作区</strong>
        <span>工作区是 Agent 读写文件、执行命令的目录，先创建一个再开始对话。</span>
      </div>
      <button class="onboarding-action" type="button" @click="openWorkspaceDialog()">
        新建工作区
      </button>
    </div>

    <div v-if="state.plan?.length" class="plan-dock">
      <PlanPanel />
    </div>
    <QuestionComposer v-if="currentQuestion" />
    <Composer v-else />
  </div>
</template>

<style scoped>
.chat-view {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.chat-view.is-home {
  justify-content: center;
  padding-bottom: 7vh;
}

.chat-view.is-home :deep(.composer-zone) {
  background: transparent;
  padding-bottom: 0;
}

.chat-scroll {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 14px 24px 0;
  scrollbar-gutter: stable;
}

.chat-column {
  width: 100%;
  max-width: 760px;
  min-height: 100%;
  margin: 0 auto;
  padding: 2px 0 20px;
  display: flex;
  flex-direction: column;
}

.message-list {
  padding-top: 6px;
}

.onboarding {
  align-self: center;
  display: flex;
  align-items: center;
  gap: 14px;
  width: min(760px, calc(100% - 48px));
  margin-bottom: 12px;
  padding: 11px 12px 11px 16px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: var(--shadow-card);
}

.onboarding-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.onboarding-copy strong {
  color: var(--ink);
  font-size: 13px;
  font-weight: 600;
}

.onboarding-copy span {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.55;
}

.onboarding-action {
  flex: 0 0 auto;
  height: 32px;
  padding: 0 12px;
  border-radius: 9px;
  background: var(--ink);
  color: #fff;
  font-size: 12.5px;
  font-weight: 600;
  transition: background 0.15s var(--ease);
}

.onboarding-action:hover {
  background: #000;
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
  border: 1px solid #f0e2c8;
  border-radius: 10px;
  background: #fdf8ee;
  color: #8a5a14;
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
  box-shadow: 0 4px 12px rgba(15, 18, 22, 0.1);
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

.plan-dock {
  flex: 0 0 auto;
  padding: 0 24px 6px;
  background: var(--paper);
}

@media (max-width: 900px) {
  .chat-scroll {
    padding: 6px 16px 0;
  }

  .plan-dock {
    padding: 0 14px 6px;
  }
}

@media (max-width: 720px) {
  .plan-dock {
    padding: 0 12px 6px;
  }
}
</style>
