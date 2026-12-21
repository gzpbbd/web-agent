import { computed, reactive } from "vue";
import type {
  AgentDto,
  ConversationDto,
  EngineInfo,
  MessageDto,
  RunEvent,
  ToolTrace,
  UserDto,
} from "@web-agent/contracts";
import { api, ApiClientError, subscribeRunEvents } from "../api/client";

export type ViewKey = "chat" | "trace" | "stats";

export interface LiveTool {
  callId: string;
  name: string;
  arguments: unknown;
  status: "running" | "done";
  ok?: boolean;
  resultPreview?: string;
  durationMs?: number;
}

export interface StreamingState {
  runId: string | null;
  text: string;
  tools: LiveTool[];
  startedAt: number;
}

export interface Notice {
  id: number;
  message: string;
  tone: "info" | "success" | "error";
}

interface ChatState {
  ready: boolean;
  bootError: string | null;
  user: UserDto | null;
  agent: AgentDto | null;
  conversations: ConversationDto[];
  currentId: string | null;
  messages: MessageDto[];
  messagesLoading: boolean;
  engineOnline: boolean;
  engineInfo: EngineInfo | null;
  workspaceName: string;
  streaming: StreamingState | null;
  reconnecting: boolean;
  runError: string | null;
  view: ViewKey;
  sidebarOpen: boolean;
  notice: Notice | null;
  serviceReachable: boolean;
  focusTick: number;
}

export const state = reactive<ChatState>({
  ready: false,
  bootError: null,
  user: null,
  agent: null,
  conversations: [],
  currentId: null,
  messages: [],
  messagesLoading: false,
  engineOnline: false,
  engineInfo: null,
  workspaceName: "web-agent",
  streaming: null,
  reconnecting: false,
  runError: null,
  view: "chat",
  sidebarOpen: false,
  notice: null,
  serviceReachable: true,
  focusTick: 0,
});

export const currentConversation = computed<ConversationDto | null>(
  () => state.conversations.find((conversation) => conversation.id === state.currentId) ?? null,
);

export const isBusy = computed(() => state.streaming !== null);

export const engineLabel = computed(
  () => state.engineInfo?.label ?? (state.engineOnline ? "Harness 引擎" : "引擎离线"),
);

/* ------------------------------------------------------------------ */
/*  Module-level stream bookkeeping                                    */
/* ------------------------------------------------------------------ */

let closeStream: (() => void) | null = null;
let streamGeneration = 0;
let selectGeneration = 0;
let healthInFlight = false;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;

function errorMessage(error: unknown): string {
  if (error instanceof ApiClientError) return error.message;
  if (error instanceof Error) return error.message;
  return "发生了未知错误";
}

function safeLocalGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeLocalSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage may be unavailable in private mode; selection still works in memory.
  }
}

function safeLocalRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export function notify(message: string, tone: Notice["tone"] = "info"): void {
  const id = Date.now() + Math.random();
  state.notice = { id, message, tone };
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    if (state.notice?.id === id) state.notice = null;
  }, 3600);
}

export function clearNotice(): void {
  state.notice = null;
  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
}

function upsertConversation(conversation: ConversationDto): void {
  const index = state.conversations.findIndex((item) => item.id === conversation.id);
  if (index >= 0) {
    state.conversations.splice(index, 1, conversation);
  } else {
    state.conversations.unshift(conversation);
  }
  state.conversations.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function stopSubscription(): void {
  streamGeneration += 1;
  if (closeStream) {
    closeStream();
    closeStream = null;
  }
}

function openRunStream(conversationId: string, runId: string): void {
  stopSubscription();
  const generation = ++streamGeneration;
  state.reconnecting = false;
  closeStream = subscribeRunEvents(conversationId, runId, {
    onOpen: () => {
      if (generation === streamGeneration) state.reconnecting = false;
    },
    onEvent: (event) => {
      if (generation === streamGeneration) handleRunEvent(event, generation);
    },
    onError: () => {
      if (generation === streamGeneration && state.streaming?.runId === runId) {
        state.reconnecting = true;
      }
    },
  });
}

function handleRunEvent(event: RunEvent, generation: number): void {
  if (generation !== streamGeneration) return;
  const streaming = state.streaming;
  if (!streaming || streaming.runId !== event.runId) return;

  switch (event.type) {
    case "run.started":
      state.reconnecting = false;
      break;
    case "message.delta":
      streaming.text += event.delta;
      state.reconnecting = false;
      break;
    case "tool.started": {
      const existing = streaming.tools.find((tool) => tool.callId === event.callId);
      if (existing) {
        existing.name = event.name;
        existing.arguments = event.arguments;
        existing.status = "running";
      } else {
        streaming.tools.push({
          callId: event.callId,
          name: event.name,
          arguments: event.arguments,
          status: "running",
        });
      }
      break;
    }
    case "tool.finished": {
      const existing = streaming.tools.find((tool) => tool.callId === event.callId);
      if (existing) {
        existing.status = "done";
        existing.ok = event.ok;
        existing.resultPreview = event.resultPreview;
        existing.durationMs = event.durationMs;
      } else {
        streaming.tools.push({
          callId: event.callId,
          name: event.name,
          arguments: undefined,
          status: "done",
          ok: event.ok,
          resultPreview: event.resultPreview,
          durationMs: event.durationMs,
        });
      }
      break;
    }
    case "run.completed":
    case "run.failed":
    case "run.cancelled":
      void finalizeRun(event, generation);
      break;
  }
}

async function finalizeRun(
  event: Extract<RunEvent, { type: "run.completed" | "run.failed" | "run.cancelled" }>,
  generation: number,
): Promise<void> {
  if (generation !== streamGeneration) return;
  const conversationId = state.currentId;
  stopSubscription();
  state.reconnecting = false;
  if (!conversationId) {
    state.streaming = null;
    return;
  }
  if (event.type === "run.failed") {
    state.runError = event.error || "模型运行失败，请稍后重试";
  }

  const draft = state.streaming;
  try {
    const data = await api.getMessages(conversationId);
    if (state.currentId === conversationId) {
      state.messages = data.messages;
    }
  } catch (error) {
    if (state.currentId === conversationId) {
      // Keep the streamed answer visible even if the refresh fails.
      if (draft && draft.text.trim()) {
        state.messages.push({
          id: `local_assistant_${Date.now()}`,
          role: "assistant",
          content: draft.text,
          runId: event.runId,
          createdAt: new Date().toISOString(),
          usage: null,
          meta: {
            model: state.engineInfo?.model,
            demoMode: state.engineInfo?.demoMode,
            tools: toToolTraces(draft.tools),
            interrupted: event.type !== "run.completed",
          },
        });
      }
      state.runError = state.runError ?? errorMessage(error);
    }
  }

  if (state.currentId === conversationId) {
    state.streaming = null;
    state.reconnecting = false;
  }
}

export function toToolTraces(tools: LiveTool[]): ToolTrace[] {
  return tools.map((tool) => ({
    callId: tool.callId,
    name: tool.name,
    arguments: tool.arguments,
    ok: tool.status === "done" ? Boolean(tool.ok) : false,
    resultPreview: tool.resultPreview,
    durationMs: tool.durationMs,
  }));
}

export async function selectConversation(id: string): Promise<void> {
  stopSubscription();
  const generation = ++selectGeneration;
  state.currentId = id;
  state.messages = [];
  state.messagesLoading = true;
  state.streaming = null;
  state.reconnecting = false;
  state.runError = null;
  state.view = "chat";
  state.sidebarOpen = false;
  safeLocalSet("wa.lastConversation", id);

  try {
    const data = await api.getMessages(id);
    if (generation !== selectGeneration || state.currentId !== id) return;
    state.messages = data.messages;
    state.messagesLoading = false;
    if (data.activeRun) {
      state.streaming = {
        runId: data.activeRun.id,
        text: "",
        tools: [],
        startedAt: Date.now(),
      };
      openRunStream(id, data.activeRun.id);
    }
  } catch (error) {
    if (generation !== selectGeneration || state.currentId !== id) return;
    state.messagesLoading = false;
    state.runError = errorMessage(error);
  }
}

export async function bootstrap(): Promise<void> {
  state.bootError = null;
  state.ready = false;
  stopSubscription();
  try {
    const data = await api.bootstrap();
    state.user = data.user;
    state.agent = data.agent;
    state.conversations = [...data.conversations];
    state.engineOnline = data.engine.online;
    state.engineInfo = data.engine.info;
    state.serviceReachable = true;
    state.workspaceName = data.workspace.name;
    state.ready = true;

    const saved = safeLocalGet("wa.lastConversation");
    const target =
      data.conversations.find((conversation) => conversation.id === saved) ??
      data.conversations[0];
    if (target) await selectConversation(target.id);
    else startNewChat();
  } catch (error) {
    state.ready = false;
    state.bootError = errorMessage(error);
  }
}

export function startNewChat(): void {
  stopSubscription();
  selectGeneration += 1;
  state.currentId = null;
  state.messages = [];
  state.messagesLoading = false;
  state.streaming = null;
  state.reconnecting = false;
  state.runError = null;
  state.view = "chat";
  state.sidebarOpen = false;
  state.focusTick += 1;
  safeLocalRemove("wa.lastConversation");
}

export function openSidebar(): void {
  state.sidebarOpen = true;
}

export function closeSidebar(): void {
  state.sidebarOpen = false;
}

export function setView(view: ViewKey): void {
  state.view = view;
}

export function dismissRunError(): void {
  state.runError = null;
}

export async function refreshHealth(): Promise<void> {
  if (healthInFlight) return;
  healthInFlight = true;
  try {
    const health = await api.health();
    state.serviceReachable = true;
    state.engineOnline = health.engine === "up";
    if (state.engineOnline && !state.engineInfo) {
      try {
        const boot = await api.bootstrap();
        state.engineInfo = boot.engine.info;
        state.engineOnline = boot.engine.online;
      } catch {
        // The next poll will try again.
      }
    }
  } catch {
    state.serviceReachable = false;
    state.engineOnline = false;
  } finally {
    healthInFlight = false;
  }
}

/**
 * Sends a message. Returns true when the server accepted the run (the
 * composer then clears its draft); returns false so the draft can be kept
 * when validation / transport failed.
 */
export async function sendMessage(rawText: string): Promise<boolean> {
  const content = rawText.trim();
  if (!content || state.streaming) return false;
  state.runError = null;
  state.view = "chat";

  let conversationId = state.currentId;
  try {
    if (!conversationId) {
      const { conversation } = await api.createConversation(state.agent?.id);
      upsertConversation(conversation);
      state.currentId = conversation.id;
      conversationId = conversation.id;
      safeLocalSet("wa.lastConversation", conversation.id);
      selectGeneration += 1;
      state.focusTick += 1;
    }
  } catch (error) {
    state.runError = errorMessage(error);
    return false;
  }

  const targetId = conversationId;
  const optimisticId = `local_user_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  state.messages.push({
    id: optimisticId,
    role: "user",
    content,
    runId: null,
    createdAt: new Date().toISOString(),
    usage: null,
    meta: null,
  });
  state.streaming = { runId: null, text: "", tools: [], startedAt: Date.now() };
  state.reconnecting = false;

  try {
    const response = await api.sendMessage(targetId, content);
    upsertConversation(response.conversation);

    if (state.currentId !== targetId) {
      // The user navigated away while the POST was in flight. The run keeps
      // going on the server; coming back will discover it through activeRun.
      return true;
    }
    if (state.streaming) {
      state.streaming.runId = response.runId;
      openRunStream(targetId, response.runId);
    } else {
      // Navigated away and back before the run id arrived.
      await selectConversation(targetId);
    }
    return true;
  } catch (error) {
    const message = errorMessage(error);
    if (state.currentId === targetId) {
      state.messages = state.messages.filter((item) => item.id !== optimisticId);
      state.streaming = null;
      state.reconnecting = false;
      state.runError = message;
    } else {
      notify(`发送失败：${message}`, "error");
    }
    return false;
  }
}

export async function cancelCurrentRun(): Promise<void> {
  const conversationId = state.currentId;
  const runId = state.streaming?.runId;
  if (!conversationId || !runId) return;
  try {
    await api.cancelRun(conversationId, runId);
  } catch (error) {
    state.runError = errorMessage(error);
  }
}

export async function renameConversation(id: string, title: string): Promise<boolean> {
  try {
    const { conversation } = await api.renameConversation(id, title);
    upsertConversation(conversation);
    notify("对话已重命名", "success");
    return true;
  } catch (error) {
    notify(`重命名失败：${errorMessage(error)}`, "error");
    return false;
  }
}

export async function deleteConversation(id: string): Promise<boolean> {
  try {
    await api.deleteConversation(id);
    const wasCurrent = state.currentId === id;
    state.conversations = state.conversations.filter((item) => item.id !== id);
    if (wasCurrent) {
      stopSubscription();
      selectGeneration += 1;
      state.currentId = null;
      state.messages = [];
      state.streaming = null;
      state.reconnecting = false;
      state.runError = null;
      state.view = "chat";
      safeLocalRemove("wa.lastConversation");
      const next = state.conversations[0];
      if (next) await selectConversation(next.id);
      else state.focusTick += 1;
    }
    notify("对话已删除", "success");
    return true;
  } catch (error) {
    notify(`删除失败：${errorMessage(error)}`, "error");
    return false;
  }
}
