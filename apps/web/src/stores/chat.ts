import { computed, reactive } from "vue";
import type {
  BootstrapDto,
  ConversationDto,
  MessageDto,
  ModelDto,
  RunEvent,
  ToolTrace,
  UserDto,
  WorkspaceDto,
} from "@web-agent/contracts";
import { api, ApiClientError, setApiUserId, subscribeRunEvents } from "../api/client";
import {
  currentConversationIdFromUrl,
  onConversationUrlChange,
  syncConversationUrl,
  type UrlSyncMode,
} from "../lib/routing";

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
  users: UserDto[];
  user: UserDto | null;
  models: ModelDto[];
  workspaces: WorkspaceDto[];
  conversations: ConversationDto[];
  currentId: string | null;
  messages: MessageDto[];
  messagesLoading: boolean;
  selectedWorkspaceId: string | null;
  selectedModelId: string | null;
  engineOnline: boolean;
  serviceReachable: boolean;
  streaming: StreamingState | null;
  reconnecting: boolean;
  runError: string | null;
  sidebarOpen: boolean;
  workspaceDialogOpen: boolean;
  workspaceError: string | null;
  notice: Notice | null;
  focusTick: number;
}

export const state = reactive<ChatState>({
  ready: false,
  bootError: null,
  users: [],
  user: null,
  models: [],
  workspaces: [],
  conversations: [],
  currentId: null,
  messages: [],
  messagesLoading: false,
  selectedWorkspaceId: null,
  selectedModelId: null,
  engineOnline: false,
  serviceReachable: true,
  streaming: null,
  reconnecting: false,
  runError: null,
  sidebarOpen: false,
  workspaceDialogOpen: false,
  workspaceError: null,
  notice: null,
  focusTick: 0,
});

export const currentConversation = computed<ConversationDto | null>(
  () => state.conversations.find((conversation) => conversation.id === state.currentId) ?? null,
);

export const selectedWorkspace = computed<WorkspaceDto | null>(
  () => state.workspaces.find((workspace) => workspace.id === state.selectedWorkspaceId) ?? null,
);

export const selectedModel = computed<ModelDto | null>(
  () => state.models.find((model) => model.id === state.selectedModelId) ?? null,
);

export const isBusy = computed(() => state.streaming !== null);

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

function persistModel(modelId: string | null): void {
  if (!state.user) return;
  if (modelId) safeLocalSet(`wa.modelId.${state.user.id}`, modelId);
}

function persistWorkspace(workspaceId: string | null): void {
  if (!state.user || !workspaceId) return;
  safeLocalSet(`wa.workspaceId.${state.user.id}`, workspaceId);
}

function persistConversation(conversationId: string | null): void {
  if (!state.user) return;
  if (conversationId) safeLocalSet(`wa.conversationId.${state.user.id}`, conversationId);
  else safeLocalRemove(`wa.conversationId.${state.user.id}`);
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
          ordinal: 0,
          role: "assistant",
          content: draft.text,
          runId: event.runId,
          createdAt: new Date().toISOString(),
          usage: null,
          meta: {
            model: selectedModel.value?.name,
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

/* ------------------------------------------------------------------ */
/*  Loading / selection                                                */
/* ------------------------------------------------------------------ */

export async function selectConversation(
  id: string,
  options: { url?: UrlSyncMode } = {},
): Promise<void> {
  stopSubscription();
  const generation = ++selectGeneration;
  state.currentId = id;
  state.messages = [];
  state.messagesLoading = true;
  state.streaming = null;
  state.reconnecting = false;
  state.runError = null;
  state.sidebarOpen = false;
  syncConversationUrl(id, options.url ?? "push");

  const conversation = state.conversations.find((item) => item.id === id);
  if (conversation) {
    if (state.workspaces.some((workspace) => workspace.id === conversation.workspaceId)) {
      state.selectedWorkspaceId = conversation.workspaceId;
      persistWorkspace(conversation.workspaceId);
    }
    if (state.models.some((model) => model.id === conversation.modelId)) {
      state.selectedModelId = conversation.modelId;
      persistModel(conversation.modelId);
    }
    persistConversation(id);
  }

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

/**
 * Keeps the address bar in sync with back/forward navigation. The store stays
 * the source of truth; the URL only projects `state.currentId`.
 */
export function installUrlRouting(): () => void {
  return onConversationUrlChange((conversationId) => {
    if (conversationId) void selectConversation(conversationId, { url: "none" });
    else startNewChat(undefined, { url: "none" });
  });
}

async function applyBootstrap(data: BootstrapDto): Promise<void> {
  state.users = data.users;
  state.user = data.user;
  state.models = data.models;
  state.workspaces = data.workspaces;
  state.conversations = [...data.conversations];
  state.engineOnline = data.engineOnline;
  state.serviceReachable = true;
  state.workspaceDialogOpen = false;
  state.workspaceError = null;
  setApiUserId(data.user.id);
  safeLocalSet("wa.userId", data.user.id);

  const savedModel = safeLocalGet(`wa.modelId.${data.user.id}`);
  state.selectedModelId =
    data.models.find((model) => model.id === savedModel)?.id ?? data.models[0]?.id ?? null;

  const savedWorkspace = safeLocalGet(`wa.workspaceId.${data.user.id}`);
  state.selectedWorkspaceId =
    data.workspaces.find((workspace) => workspace.id === savedWorkspace)?.id ??
    data.workspaces[0]?.id ??
    null;

  // `/c/<id>` 直达会话；其它情况回到纯输入框首页。URL 指向当前用户看不到
  // 的会话时（分享链接、切换账号）清掉地址，避免留在错误页面。
  const urlConversationId = currentConversationIdFromUrl();
  if (urlConversationId && data.conversations.some((item) => item.id === urlConversationId)) {
    await selectConversation(urlConversationId, { url: "none" });
    return;
  }
  startNewChat(state.selectedWorkspaceId ?? undefined, { url: "replace" });
}

export async function bootstrap(): Promise<void> {
  state.bootError = null;
  state.ready = false;
  stopSubscription();
  setApiUserId(safeLocalGet("wa.userId"));
  try {
    const data = await api.bootstrap();
    state.ready = true;
    await applyBootstrap(data);
  } catch (error) {
    state.ready = false;
    state.bootError = errorMessage(error);
  }
}

export async function switchUser(userId: string): Promise<void> {
  if (!state.users.some((user) => user.id === userId) || state.user?.id === userId) return;
  const previousUserId = state.user?.id ?? null;
  stopSubscription();
  selectGeneration += 1;
  state.currentId = null;
  state.messages = [];
  state.messagesLoading = false;
  state.streaming = null;
  state.reconnecting = false;
  state.runError = null;
  state.sidebarOpen = false;
  state.workspaceDialogOpen = false;
  setApiUserId(userId);
  safeLocalSet("wa.userId", userId);
  try {
    const data = await api.bootstrap();
    await applyBootstrap(data);
  } catch (error) {
    if (previousUserId) {
      setApiUserId(previousUserId);
      safeLocalSet("wa.userId", previousUserId);
    }
    notify(`切换用户失败：${errorMessage(error)}`, "error");
  }
}

export function startNewChat(
  workspaceId?: string,
  options: { url?: UrlSyncMode } = {},
): void {
  stopSubscription();
  selectGeneration += 1;
  state.currentId = null;
  state.messages = [];
  state.messagesLoading = false;
  state.streaming = null;
  state.reconnecting = false;
  state.runError = null;
  state.sidebarOpen = false;
  state.workspaceDialogOpen = false;
  syncConversationUrl(null, options.url ?? "push");

  if (workspaceId && state.workspaces.some((workspace) => workspace.id === workspaceId)) {
    state.selectedWorkspaceId = workspaceId;
  } else if (
    !state.selectedWorkspaceId ||
    !state.workspaces.some((workspace) => workspace.id === state.selectedWorkspaceId)
  ) {
    state.selectedWorkspaceId = state.workspaces[0]?.id ?? null;
  }
  persistWorkspace(state.selectedWorkspaceId);
  persistConversation(null);
  state.focusTick += 1;
}

/** Switching workspace while a conversation is open starts a new draft there. */
export function selectWorkspace(workspaceId: string): void {
  if (!state.workspaces.some((workspace) => workspace.id === workspaceId)) return;
  const current = currentConversation.value;
  if (state.currentId && current) {
    if (current.workspaceId === workspaceId) return;
    startNewChat(workspaceId);
    return;
  }
  state.selectedWorkspaceId = workspaceId;
  persistWorkspace(workspaceId);
  state.focusTick += 1;
}

export function selectModel(modelId: string): void {
  if (!state.models.some((model) => model.id === modelId)) return;
  state.selectedModelId = modelId;
  persistModel(modelId);
}

/* ------------------------------------------------------------------ */
/*  Workspaces                                                         */
/* ------------------------------------------------------------------ */

export function openWorkspaceDialog(): void {
  state.workspaceError = null;
  state.workspaceDialogOpen = true;
  state.sidebarOpen = false;
}

export function closeWorkspaceDialog(): void {
  state.workspaceDialogOpen = false;
  state.workspaceError = null;
}

export async function createWorkspace(pathInput: string): Promise<boolean> {
  state.workspaceError = null;
  try {
    const { workspace } = await api.createWorkspace({ path: pathInput });
    state.workspaces.push(workspace);
    state.workspaces.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    state.workspaceDialogOpen = false;
    state.workspaceError = null;
    notify("工作区已创建", "success");
    startNewChat(workspace.id);
    return true;
  } catch (error) {
    state.workspaceError = errorMessage(error);
    return false;
  }
}

export async function renameWorkspace(workspaceId: string, nameInput: string): Promise<boolean> {
  const name = nameInput.trim();
  if (!name) return false;
  try {
    const { workspace } = await api.renameWorkspace(workspaceId, name);
    const index = state.workspaces.findIndex((item) => item.id === workspaceId);
    if (index >= 0) state.workspaces.splice(index, 1, workspace);
    for (const conversation of state.conversations) {
      if (conversation.workspaceId === workspaceId) conversation.workspaceName = workspace.name;
    }
    notify("工作区已重命名", "success");
    return true;
  } catch (error) {
    notify(`重命名失败：${errorMessage(error)}`, "error");
    return false;
  }
}

/* ------------------------------------------------------------------ */
/*  UI state                                                           */
/* ------------------------------------------------------------------ */

export function openSidebar(): void {
  state.sidebarOpen = true;
}

export function closeSidebar(): void {
  state.sidebarOpen = false;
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
  } catch {
    state.serviceReachable = false;
    state.engineOnline = false;
  } finally {
    healthInFlight = false;
  }
}

/* ------------------------------------------------------------------ */
/*  Sending / cancel                                                   */
/* ------------------------------------------------------------------ */

/**
 * Sends a message. Returns true when the server accepted the run (the
 * composer then clears its draft); returns false so the draft can be kept
 * when validation / transport failed.
 */
export async function sendMessage(rawText: string): Promise<boolean> {
  const content = rawText.trim();
  if (!content || state.streaming) return false;
  state.runError = null;

  if (!state.engineOnline) {
    state.runError = "Harness 引擎离线，暂时无法发送消息";
    return false;
  }
  if (!state.selectedWorkspaceId || !state.workspaces.some((w) => w.id === state.selectedWorkspaceId)) {
    state.runError = "请先新建或选择一个工作区";
    openWorkspaceDialog();
    return false;
  }
  const modelId = state.selectedModelId;
  if (!modelId || !state.models.some((model) => model.id === modelId)) {
    state.runError = "还没有可用的模型配置";
    return false;
  }
  const workspaceId = state.selectedWorkspaceId;

  let conversationId = state.currentId;
  try {
    if (!conversationId) {
      const { conversation } = await api.createConversation({ workspaceId, modelId });
      upsertConversation(conversation);
      state.currentId = conversation.id;
      conversationId = conversation.id;
      syncConversationUrl(conversation.id, "push");
      safeLocalSet("wa.lastConversation", conversation.id);
      persistConversation(conversation.id);
      selectGeneration += 1;
    }
  } catch (error) {
    state.runError = errorMessage(error);
    return false;
  }

  const targetId = conversationId;
  const optimisticId = `local_user_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  state.messages.push({
    id: optimisticId,
    ordinal: 0,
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
    const response = await api.sendMessage(targetId, content, modelId);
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
