import { computed, reactive } from "vue";
import type {
  AttachmentDto,
  ApprovalDto,
  BootstrapDto,
  ConversationTraceDto,
  ConversationDto,
  DeviceDto,
  DeviceSetupDto,
  MessageDto,
  ModelDto,
  PermissionMode,
  RunEvent,
  ScheduledTaskDto,
  TodoItem,
  ToolTrace,
  ThreadDeviceDto,
  UserDto,
  UserQuestionAnswer,
  UserQuestionDto,
  UserQuestionReplyInput,
  WorkspaceDto,
} from "@web-agent/contracts";
import { api, ApiClientError, subscribeRunEvents } from "../api/client";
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
  /** 执行这次调用的设备（本机设备也会带上），用于卡片标注。 */
  deviceId?: string;
}

/**
 * One assistant step in flight: the narration streamed so far and the tool
 * calls requested in that step. Steps are appended in event order, so the
 * live view reads text → tools → text → tools … like the persisted transcript.
 */
export interface StreamingStep {
  text: string;
  tools: LiveTool[];
}

export interface StreamingState {
  runId: string | null;
  steps: StreamingStep[];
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
  /** v6 账号：unknown（还没探测）→ signed-in / signed-out */
  auth: "unknown" | "signed-in" | "signed-out";
  authBusy: boolean;
  authError: string | null;
  settingsOpen: boolean;
  settingsTab: "account" | "models";
  users: UserDto[];
  user: UserDto | null;
  models: ModelDto[];
  workspaces: WorkspaceDto[];
  devices: DeviceDto[];
  /** 当前会话已挂载的设备（含在线状态）；新会话为空，头部改用所选工作区的设备。 */
  threadDevices: ThreadDeviceDto[];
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
  deviceDialogOpen: boolean;
  deviceBusy: boolean;
  deviceError: string | null;
  /** 刚创建、Runner 还没连上的设备：对话框里继续显示启动命令。 */
  pendingDevice: { device: DeviceDto; token: string; setup?: DeviceSetupDto } | null;
  notice: Notice | null;
  focusTick: number;
  pendingApprovals: ApprovalDto[];
  /** ask_user 提问：等用户回答（按会话归属，输入区只显示当前会话的）。 */
  pendingQuestions: UserQuestionDto[];
  plan: TodoItem[] | null;
  /** Uploaded but not yet sent with a message (runId is null on the server). */
  pendingAttachments: AttachmentDto[];
  uploading: boolean;
  traceOpen: boolean;
  trace: ConversationTraceDto | null;
  traceLoading: boolean;
  /** Selected run inside the trace drawer (null = latest). */
  traceRunId: string | null;
  /** Non-null while the drawer shows a subagent's trace instead of the parent's. */
  traceChildId: string | null;
  forking: boolean;
  /** 新会话（还没有 currentId）时在输入框里选的权限模式，创建会话时带过去。 */
  draftPermissionMode: PermissionMode;
  /** 当前会话的定时任务（schedule_create 工具创建）。 */
  schedules: ScheduledTaskDto[];
}

export const state = reactive<ChatState>({
  ready: false,
  bootError: null,
  auth: "unknown",
  authBusy: false,
  authError: null,
  settingsOpen: false,
  settingsTab: "account",
  users: [],
  user: null,
  models: [],
  workspaces: [],
  devices: [],
  threadDevices: [],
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
  deviceDialogOpen: false,
  deviceBusy: false,
  deviceError: null,
  pendingDevice: null,
  notice: null,
  focusTick: 0,
  pendingApprovals: [],
  pendingQuestions: [],
  plan: null,
  pendingAttachments: [],
  uploading: false,
  traceOpen: false,
  trace: null,
  traceLoading: false,
  traceRunId: null,
  traceChildId: null,
  forking: false,
  draftPermissionMode: "auto",
  schedules: [],
});

/** 当前会话里等待回答的提问（多个时取最早的一个）。 */
export const currentQuestion = computed<UserQuestionDto | null>(
  () => state.pendingQuestions.find((question) => question.threadId === state.currentId) ?? null,
);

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

export const hasDraftContent = computed(
  () => state.pendingAttachments.length > 0,
);

/* ------------------------------------------------------------------ */
/*  Devices                                                            */
/* ------------------------------------------------------------------ */

export const localDevice = computed<DeviceDto | null>(
  () => state.devices.find((device) => device.kind === "local") ?? null,
);

export const onlineDeviceCount = computed(
  () => state.devices.filter((device) => device.online).length,
);

export function deviceById(deviceId: string | null | undefined): DeviceDto | null {
  if (!deviceId) return null;
  return state.devices.find((device) => device.id === deviceId) ?? null;
}

/** 设备显示名；未知设备退回 id。 */
export function deviceLabel(deviceId: string | null | undefined): string | undefined {
  if (!deviceId) return undefined;
  return deviceById(deviceId)?.name ?? deviceId;
}

/** 还没挂到当前会话里的设备所对应的工作区，供「挂载设备」下拉使用。 */
export const mountableWorkspaces = computed<WorkspaceDto[]>(() =>
  state.workspaces.filter(
    (workspace) => !state.threadDevices.some((device) => device.deviceId === workspace.deviceId),
  ),
);

export function openDeviceDialog(): void {
  state.deviceDialogOpen = true;
  state.deviceError = null;
}

export function closeDeviceDialog(): void {
  if (state.deviceBusy) return;
  state.deviceDialogOpen = false;
  state.deviceError = null;
  state.pendingDevice = null;
}

export async function refreshDevices(): Promise<void> {
  try {
    const { devices } = await api.listDevices();
    state.devices = devices;
    if (state.currentId) {
      const { devices: mounted } = await api.threadDevices(state.currentId);
      state.threadDevices = mounted;
    }
  } catch {
    // 状态刷新失败不打扰用户，下一轮心跳再试。
  }
}

let devicePollTimer: ReturnType<typeof setInterval> | null = null;

/** 新设备注册后轮询直到 Runner 上线，期间对话框一直显示启动命令。 */
function pollDeviceOnline(deviceId: string, deviceName: string): void {
  if (devicePollTimer) clearInterval(devicePollTimer);
  let attempts = 0;
  devicePollTimer = setInterval(() => {
    attempts += 1;
    void refreshDevices().then(() => {
      if (deviceById(deviceId)?.online) {
        notify(`设备「${deviceName}」已上线`, "success");
        state.pendingDevice = null;
        if (devicePollTimer) clearInterval(devicePollTimer);
        devicePollTimer = null;
      }
    });
    if (attempts > 60 && devicePollTimer) {
      clearInterval(devicePollTimer);
      devicePollTimer = null;
    }
  }, 2000);
}

export async function createDevice(nameInput: string, visibility: "private" | "public" = "private"): Promise<boolean> {
  const name = nameInput.trim();
  if (!name || state.deviceBusy) return false;
  state.deviceBusy = true;
  state.deviceError = null;
  try {
    const created = await api.createDevice(name, visibility);
    state.devices.push(created.device);
    state.pendingDevice = created;
    pollDeviceOnline(created.device.id, created.device.name);
    return true;
  } catch (error) {
    state.deviceError = errorMessage(error);
    return false;
  } finally {
    state.deviceBusy = false;
  }
}

/** v10：给设备改名（仅自己名下的设备）。 */
export async function renameDevice(deviceId: string, nameInput: string): Promise<boolean> {
  const name = nameInput.trim();
  const device = deviceById(deviceId);
  if (!name || !device) return false;
  try {
    const { device: updated } = await api.renameDevice(deviceId, name);
    state.devices = state.devices.map((item) => (item.id === deviceId ? updated : item));
    state.threadDevices = state.threadDevices.map((item) =>
      item.deviceId === deviceId ? { ...item, deviceName: updated.name } : item,
    );
    if (state.pendingDevice?.device.id === deviceId) {
      state.pendingDevice = { ...state.pendingDevice, device: updated };
    }
    notify(`设备已重命名为「${updated.name}」`, "success");
    return true;
  } catch (error) {
    notify(`重命名失败：${errorMessage(error)}`, "error");
    return false;
  }
}

/**
 * 重新打开某台 Runner 设备的启动命令（凭证由管理端重新签发，关掉对话框也能找回来）。
 */
export async function showDeviceSetup(deviceId: string): Promise<void> {
  const device = deviceById(deviceId);
  if (!device) return;
  state.deviceDialogOpen = true;
  state.deviceError = null;
  try {
    const issued = await api.deviceToken(deviceId);
    state.pendingDevice = { device, token: issued.token, setup: issued.setup };
    if (!device.online) pollDeviceOnline(device.id, device.name);
  } catch (error) {
    state.deviceError = `获取设备凭证失败：${errorMessage(error)}`;
  }
}

export async function revokeDevice(deviceId: string): Promise<void> {
  const device = deviceById(deviceId);
  if (!device || device.kind === "local") return;
  // v10：删除设备 = 吊销凭证，不可撤销，先确认（与会话 / 模型删除一致）。
  if (!window.confirm(`确定删除设备「${device.name}」？该设备的 Runner 凭证会被立即吊销，需要重新添加设备并重跑启动命令。`)) return;
  try {
    await api.revokeDevice(deviceId);
    state.devices = state.devices.filter((item) => item.id !== deviceId);
    state.threadDevices = state.threadDevices.filter((item) => item.deviceId !== deviceId);
    if (state.pendingDevice?.device.id === deviceId) state.pendingDevice = null;
    notify(`设备「${device.name}」已删除`, "success");
  } catch (error) {
    notify(`删除设备失败：${errorMessage(error)}`, "error");
  }
}

/** 把某个工作区所在的设备挂到当前会话，Agent 之后可以在它上面执行工具。 */
export async function enrollDevice(workspaceId: string): Promise<boolean> {
  if (!state.currentId) return false;
  try {
    await api.enrollDevice(state.currentId, workspaceId);
    const { devices } = await api.threadDevices(state.currentId);
    state.threadDevices = devices;
    syncConversationExtras(state.currentId);
    const mounted = devices.find((device) => device.workspaceId === workspaceId);
    notify(`已挂载工作区「${mounted?.workspaceName ?? "工作区"}」`, "success");
    return true;
  } catch (error) {
    notify(`挂载工作区失败：${errorMessage(error)}`, "error");
    return false;
  }
}

/** 从会话移除一个额外挂载的工作区（主工作区不能移除）。 */
export async function removeDevice(deviceId: string): Promise<boolean> {
  const conversationId = state.currentId;
  if (!conversationId) return false;
  try {
    await api.removeConversationDevice(conversationId, deviceId);
    const { devices } = await api.threadDevices(conversationId);
    if (state.currentId === conversationId) {
      state.threadDevices = devices;
      syncConversationExtras(conversationId);
    }
    notify("已从会话移除该工作区", "success");
    return true;
  } catch (error) {
    notify(`移除工作区失败：${errorMessage(error)}`, "error");
    return false;
  }
}

/** 把当前会话的 threadDevices（非主行）同步到会话对象上，侧栏 +N 徽标据此显示。 */
function syncConversationExtras(conversationId: string): void {
  const conversation = state.conversations.find((item) => item.id === conversationId);
  if (!conversation) return;
  conversation.extraWorkspaces = state.threadDevices.filter((device) => !device.isPrimary);
}

async function loadThreadDevices(conversationId: string, generation: number): Promise<void> {
  try {
    const { devices } = await api.threadDevices(conversationId);
    if (generation !== selectGeneration || state.currentId !== conversationId) return;
    state.threadDevices = devices;
    syncConversationExtras(conversationId);
  } catch {
    // 管理端没有这个接口时，头部只显示工作区所在设备。
  }
}

/* ------------------------------------------------------------------ */
/*  Module-level stream bookkeeping                                    */
/* ------------------------------------------------------------------ */

let closeStream: (() => void) | null = null;
let streamGeneration = 0;
let selectGeneration = 0;
let healthInFlight = false;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
let approvalTimer: ReturnType<typeof setInterval> | null = null;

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

async function refreshApprovals(): Promise<void> {
  if (!state.ready) return;
  try {
    const { approvals } = await api.listApprovals();
    state.pendingApprovals = approvals;
  } catch {
    // Polling is best-effort; the next tick retries.
  }
}

async function refreshQuestions(): Promise<void> {
  if (!state.ready) return;
  try {
    const { questions } = await api.listQuestions();
    state.pendingQuestions = questions;
  } catch {
    // Polling is best-effort; the next tick retries.
  }
}

function startApprovalPolling(): void {
  if (approvalTimer) return;
  approvalTimer = setInterval(() => {
    void refreshApprovals();
    void refreshQuestions();
  }, 1500);
}

async function replyQuestion(questionId: string, input: UserQuestionReplyInput): Promise<void> {
  state.pendingQuestions = state.pendingQuestions.filter((item) => item.id !== questionId);
  try {
    await api.replyQuestion(questionId, input);
  } catch (error) {
    notify(`回答提交失败：${errorMessage(error)}`, "error");
    await refreshQuestions();
  }
}

/** 提交 ask_user 提问的回答（只带回答了的问题）。 */
export function answerQuestion(questionId: string, answers: UserQuestionAnswer[]): Promise<void> {
  return replyQuestion(questionId, { action: "answer", answers });
}

/** 跳过整批提问：Agent 会按合理假设继续。 */
export function skipQuestion(questionId: string): Promise<void> {
  return replyQuestion(questionId, { action: "skip" });
}

export async function decideApproval(
  approvalId: string,
  approved: boolean,
  reason?: string,
): Promise<void> {
  state.pendingApprovals = state.pendingApprovals.filter((item) => item.id !== approvalId);
  try {
    await api.decideApproval(approvalId, { approved, reason });
  } catch (error) {
    notify(`审批失败：${errorMessage(error)}`, "error");
    await refreshApprovals();
  }
}

export async function setPermissionMode(mode: PermissionMode): Promise<void> {
  if (!state.currentId) {
    notify("请先选择或创建会话", "error");
    return;
  }
  try {
    const { conversation } = await api.updateConversation(state.currentId, {
      permissionMode: mode,
    });
    upsertConversation(conversation);
  } catch (error) {
    notify(`权限模式修改失败：${errorMessage(error)}`, "error");
  }
}

/** 输入框里的权限下拉：已有会话直接保存；新会话先记在草稿里，创建会话时一起提交。 */
export async function choosePermissionMode(mode: PermissionMode): Promise<void> {
  if (!state.currentId) {
    state.draftPermissionMode = mode;
    return;
  }
  await setPermissionMode(mode);
}

function upsertConversation(conversation: ConversationDto): void {
  const index = state.conversations.findIndex((item) => item.id === conversation.id);
  if (index >= 0) {
    const existing = state.conversations[index]!;
    // 标题/权限等局部更新不会带回 extraWorkspaces，保留已有的那份。
    state.conversations.splice(index, 1, {
      ...existing,
      ...conversation,
      extraWorkspaces: conversation.extraWorkspaces ?? existing.extraWorkspaces,
    });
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
    case "message.delta":
      state.reconnecting = false;
      break;
    case "plan.updated":
      // todo_write 的实时更新：让计划面板跟着 agent 走，而不是等 run 结束。
      state.plan = event.todos;
      break;
    case "tool.finished":
      // schedule_* 工具会改动本会话的定时任务列表：面板跟着刷新。
      if (event.name.startsWith("schedule_") && state.currentId) {
        void loadSchedules(state.currentId, generation);
      }
      break;
    case "run.completed":
    case "run.failed":
    case "run.cancelled":
      void finalizeRun(event, generation);
      return;
  }
  applyStreamEvent(streaming.steps, event);
}

/**
 * Applies one streaming event to the ordered step list (mutates `steps`).
 * Text deltas continue the current step while it has no tool calls; a tool
 * started joins the current step when it has no tools yet or still has a
 * running call (parallel read-only batch), otherwise it opens the next step.
 */
export function applyStreamEvent(steps: StreamingStep[], event: RunEvent): void {
  switch (event.type) {
    case "message.delta": {
      const last = steps[steps.length - 1];
      if (last && last.tools.length === 0) last.text += event.delta;
      else steps.push({ text: event.delta, tools: [] });
      break;
    }
    case "tool.started": {
      const existing = findLiveTool(steps, event.callId);
      if (existing) {
        existing.name = event.name;
        existing.arguments = event.arguments;
        existing.status = "running";
        break;
      }
      const tool: LiveTool = {
        callId: event.callId,
        name: event.name,
        arguments: event.arguments,
        status: "running",
        deviceId: event.deviceId,
      };
      const last = steps[steps.length - 1];
      if (last && (last.tools.length === 0 || last.tools.some((item) => item.status === "running"))) {
        last.tools.push(tool);
      } else {
        steps.push({ text: "", tools: [tool] });
      }
      break;
    }
    case "tool.finished": {
      const existing = findLiveTool(steps, event.callId);
      if (existing) {
        existing.status = "done";
        existing.ok = event.ok;
        existing.resultPreview = event.resultPreview;
        existing.durationMs = event.durationMs;
        if (event.deviceId) existing.deviceId = event.deviceId;
        break;
      }
      const tool: LiveTool = {
        callId: event.callId,
        name: event.name,
        arguments: undefined,
        status: "done",
        ok: event.ok,
        resultPreview: event.resultPreview,
        durationMs: event.durationMs,
        deviceId: event.deviceId,
      };
      const last = steps[steps.length - 1];
      if (last) last.tools.push(tool);
      else steps.push({ text: "", tools: [tool] });
      break;
    }
    default:
      break;
  }
}

function findLiveTool(steps: StreamingStep[], callId: string): LiveTool | undefined {
  for (const step of steps) {
    const found = step.tools.find((tool) => tool.callId === callId);
    if (found) return found;
  }
  return undefined;
}

/** All live tools across steps (for the local fallback message when a refresh fails). */
function streamingTools(steps: StreamingStep[]): LiveTool[] {
  return steps.flatMap((step) => step.tools);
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
      state.plan = data.plan ?? null;
    }
    if (state.currentId === conversationId) {
      void loadSchedules(conversationId, selectGeneration);
    }
  } catch (error) {
    if (state.currentId === conversationId) {
      // Keep the streamed answer visible even if the refresh fails.
      const draftText = draft ? draft.steps.map((step) => step.text).join("") : "";
      if (draft && draftText.trim()) {
        state.messages.push({
          id: `local_assistant_${Date.now()}`,
          ordinal: 0,
          role: "assistant",
          content: draftText,
          runId: event.runId,
          createdAt: new Date().toISOString(),
          usage: null,
          meta: {
            model: selectedModel.value?.name,
            tools: toToolTraces(streamingTools(draft.steps)),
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
  state.plan = null;
  state.schedules = [];
  state.pendingAttachments = [];
  state.trace = null;
  state.traceRunId = null;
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
    state.plan = data.plan ?? null;
    state.messagesLoading = false;
    void loadThreadDevices(id, generation);
    void loadPendingAttachments(id, generation);
    void loadSchedules(id, generation);
    if (data.activeRun) {
      // 正在进行的这一轮：已经落库的步骤（assistant 行）先不放进来。
      // 事件流会从 cursor=0 回放整轮事件并把过程重建到 state.streaming.steps，
      // 两边同时渲染，同一次执行就会显示成前后两段（切分）。等 run 结束，
      // finalizeRun 会整段重新拉取消息，届时再显示落库的版本。
      state.messages = data.messages.filter(
        (message) => message.role === "user" || message.runId !== data.activeRun!.id,
      );
      state.streaming = {
        runId: data.activeRun.id,
        steps: [],
        startedAt: Date.now(),
      };
      openRunStream(id, data.activeRun.id);
    } else {
      state.messages = data.messages;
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
  state.devices = data.devices;
  state.conversations = [...data.conversations];
  state.engineOnline = data.engineOnline;
  state.serviceReachable = true;
  state.workspaceDialogOpen = false;
  state.workspaceError = null;
  state.deviceDialogOpen = false;
  state.deviceError = null;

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
  try {
    // 先问「我是谁」：未登录时 /api/auth/me 返回 200 { user: null }，
    // 不必去撞 /api/bootstrap 的 401（浏览器会把每个 401 记成控制台报错）。
    const me = await api.me();
    if (!me.user) {
      resetToSignedOut();
      return;
    }
    const data = await api.bootstrap();
    state.auth = "signed-in";
    state.authError = null;
    state.ready = true;
    await applyBootstrap(data);
    startApprovalPolling();
    void refreshApprovals();
    void refreshQuestions();
  } catch (error) {
    state.ready = false;
    if (error instanceof ApiClientError && error.status === 401) {
      // 没有登录态：显示登录页（不是错误）。
      state.auth = "signed-out";
      state.user = null;
      state.conversations = [];
      state.messages = [];
      state.currentId = null;
      state.streaming = null;
      state.authError = null;
    } else {
      state.bootError = errorMessage(error);
    }
  }
}

/* ------------------------------------------------------------------ */
/*  v6: 账号（登录 / 注册 / 退出 / 设置）                               */
/* ------------------------------------------------------------------ */

function resetToSignedOut(): void {
  stopSubscription();
  selectGeneration += 1;
  state.auth = "signed-out";
  state.ready = false;
  state.user = null;
  state.users = [];
  state.models = [];
  state.workspaces = [];
  state.conversations = [];
  state.messages = [];
  state.currentId = null;
  state.messagesLoading = false;
  state.streaming = null;
  state.reconnecting = false;
  state.runError = null;
  state.sidebarOpen = false;
  state.workspaceDialogOpen = false;
  state.settingsOpen = false;
  state.authError = null;
  state.devices = [];
  state.threadDevices = [];
}

export async function signIn(account: string, password: string): Promise<boolean> {
  if (state.authBusy) return false;
  state.authBusy = true;
  state.authError = null;
  try {
    await api.login(account.trim(), password);
    await bootstrap();
    return state.auth === "signed-in";
  } catch (error) {
    state.authError = errorMessage(error);
    return false;
  } finally {
    state.authBusy = false;
  }
}

export async function signOut(): Promise<void> {
  try {
    await api.logout();
  } catch {
    // 会话可能已经失效，清本地状态即可。
  }
  resetToSignedOut();
}

/** 改密 / 重置密码成功后服务端已吊销所有会话，本地回到登录页。 */
export function forceSignedOut(message?: string): void {
  resetToSignedOut();
  state.authError = message ?? null;
}

export function openSettings(tab: "account" | "models" = "account"): void {
  state.settingsTab = tab;
  state.settingsOpen = true;
}

export function closeSettings(): void {
  state.settingsOpen = false;
}

/** 设置页改完模型后刷新模型列表（输入框的模型下拉跟着变）。 */
export async function refreshModels(): Promise<void> {
  try {
    const { models } = await api.listModels();
    state.models = models;
    if (!state.selectedModelId || !models.some((model) => model.id === state.selectedModelId)) {
      state.selectedModelId = models[0]?.id ?? null;
      persistModel(state.selectedModelId);
    }
  } catch (error) {
    notify(`读取模型配置失败：${errorMessage(error)}`, "error");
  }
}

export async function renameConversation(conversationId: string, title: string): Promise<boolean> {
  const next = title.trim();
  if (!next) return false;
  try {
    const { conversation } = await api.updateConversation(conversationId, { title: next });
    upsertConversation(conversation);
    return true;
  } catch (error) {
    notify(`重命名失败：${errorMessage(error)}`, "error");
    return false;
  }
}

export async function deleteConversation(conversationId: string): Promise<void> {
  try {
    await api.deleteConversation(conversationId);
    state.conversations = state.conversations.filter((item) => item.id !== conversationId);
    if (state.currentId === conversationId) startNewChat(undefined, { url: "replace" });
  } catch (error) {
    notify(`删除会话失败：${errorMessage(error)}`, "error");
  }
}

/** 重新生成最后一条回答：删掉上一轮回答、保留用户消息，再用当前模型重跑。 */
export async function retryLastRun(): Promise<void> {
  const conversationId = state.currentId;
  if (!conversationId || state.streaming) return;
  state.runError = null;
  const lastUserIndex = state.messages.map((message) => message.role).lastIndexOf("user");
  if (lastUserIndex >= 0) state.messages = state.messages.slice(0, lastUserIndex + 1);
  state.streaming = { runId: null, steps: [], startedAt: Date.now() };
  state.reconnecting = false;
  try {
    const response = await api.retryConversation(conversationId, state.selectedModelId ?? undefined);
    upsertConversation(response.conversation);
    if (state.currentId !== conversationId) return;
    if (state.streaming) {
      state.streaming.runId = response.runId;
      openRunStream(conversationId, response.runId);
    }
  } catch (error) {
    state.streaming = null;
    state.runError = errorMessage(error);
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
  state.threadDevices = [];
  state.plan = null;
  state.schedules = [];
  state.draftPermissionMode = "auto";
  state.pendingAttachments = [];
  state.trace = null;
  state.traceRunId = null;
  state.traceOpen = false;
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

export async function createWorkspace(pathInput: string, deviceId?: string): Promise<boolean> {
  state.workspaceError = null;
  try {
    const { workspace } = await api.createWorkspace({ path: pathInput, deviceId });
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
    // 未登录时不去拉设备列表（否则登录页会看到一条 401 的控制台报错）。
    if (state.auth === "signed-in" && state.ready) await refreshDevices();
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
/**
 * Uploads files into the current conversation (creating one when this is a
 * fresh draft) and queues them for the next message.
 */
export async function attachFiles(files: File[]): Promise<void> {
  if (files.length === 0 || state.uploading || state.streaming) return;
  if (!state.engineOnline) {
    notify("Harness 引擎离线，暂时无法上传文件", "error");
    return;
  }
  if (!state.selectedWorkspaceId || !state.selectedModelId) {
    notify("请先选择工作区和模型，再上传文件", "error");
    return;
  }
  // 附件只会写进「本机设备」的工作区。输入框的附件按钮被禁用只是 UI 提示，
  // 拖拽上传也走这里，所以在 store 里统一拦截（远程 / 公开设备暂不支持）。
  const workspaceId = currentConversation.value?.workspaceId ?? state.selectedWorkspaceId;
  const workspace = state.workspaces.find((item) => item.id === workspaceId);
  const device = workspace ? state.devices.find((item) => item.id === workspace.deviceId) : null;
  if (device?.kind !== "local") {
    notify("暂不支持向远程设备上的工作区上传文件，请使用本机工作区", "error");
    return;
  }
  state.uploading = true;
  /** 本次上传是否是「为了传文件才刚建的空会话」：失败时要把它删掉。 */
  let createdId: string | null = null;
  try {
    let conversationId = state.currentId;
    if (!conversationId) {
      const { conversation } = await api.createConversation({
        workspaceId: state.selectedWorkspaceId,
        modelId: state.selectedModelId,
        permissionMode: state.draftPermissionMode,
      });
      upsertConversation(conversation);
      state.currentId = conversation.id;
      conversationId = conversation.id;
      createdId = conversation.id;
      syncConversationUrl(conversation.id, "push");
      safeLocalSet("wa.lastConversation", conversation.id);
      persistConversation(conversation.id);
      selectGeneration += 1;
      // 新会话刚创建：把它的（主）工作区读出来，输入区的工作区菜单才有内容。
      state.threadDevices = [];
      void loadThreadDevices(conversation.id, selectGeneration);
    }
    const { attachments } = await api.uploadAttachments(conversationId, files);
    if (state.currentId === conversationId) {
      state.pendingAttachments.push(...attachments);
    }
    state.focusTick += 1;
  } catch (error) {
    notify(`上传失败：${errorMessage(error)}`, "error");
    // 为了上传才新建的会话还是空的：传失败就删掉，别在侧栏留下一条没有消息的会话。
    if (createdId && state.currentId === createdId) {
      await deleteConversation(createdId).catch(() => undefined);
    }
  } finally {
    state.uploading = false;
  }
}

export async function removeAttachment(attachmentId: string): Promise<void> {
  const conversationId = state.currentId;
  const target = state.pendingAttachments.find((item) => item.id === attachmentId);
  if (!conversationId || !target) return;
  state.pendingAttachments = state.pendingAttachments.filter((item) => item.id !== attachmentId);
  try {
    await api.removeAttachment(conversationId, attachmentId);
  } catch (error) {
    notify(`移除附件失败：${errorMessage(error)}`, "error");
  }
}

async function loadPendingAttachments(conversationId: string, generation: number): Promise<void> {
  try {
    const { attachments } = await api.listAttachments(conversationId);
    if (generation !== selectGeneration || state.currentId !== conversationId) return;
    const queued = new Set(state.pendingAttachments.map((item) => item.id));
    for (const attachment of attachments) {
      if (attachment.runId === null && !queued.has(attachment.id)) {
        state.pendingAttachments.push(attachment);
      }
    }
  } catch {
    // Attachments are optional; a failure here must not block the chat.
  }
}

async function loadSchedules(conversationId: string, generation: number): Promise<void> {
  try {
    const { schedules } = await api.listSchedules(conversationId);
    if (generation !== selectGeneration || state.currentId !== conversationId) return;
    state.schedules = schedules;
  } catch {
    // The schedule panel is optional; a failure here must not block the chat.
  }
}

/** Pauses / resumes one scheduled task of the open conversation. */
export async function toggleSchedule(task: ScheduledTaskDto): Promise<void> {
  try {
    const { schedule } = await api.updateSchedule(task.id, { enabled: !task.enabled });
    const index = state.schedules.findIndex((item) => item.id === schedule.id);
    if (index >= 0) state.schedules.splice(index, 1, schedule);
    notify(schedule.enabled ? `已启用定时任务「${schedule.title}」` : `已暂停定时任务「${schedule.title}」`, "success");
  } catch (error) {
    notify(`操作失败：${errorMessage(error)}`, "error");
  }
}

export async function removeSchedule(scheduleId: string): Promise<void> {
  try {
    await api.deleteSchedule(scheduleId);
    state.schedules = state.schedules.filter((item) => item.id !== scheduleId);
    notify("已删除定时任务", "success");
  } catch (error) {
    notify(`删除失败：${errorMessage(error)}`, "error");
  }
}

/** Forks the open conversation (optionally up to one message) into a new one. */
export async function forkCurrent(throughOrdinal?: number): Promise<void> {
  const conversationId = state.currentId;
  if (!conversationId || state.forking) return;
  state.forking = true;
  try {
    const { conversation } = await api.forkConversation(conversationId, { throughOrdinal });
    upsertConversation(conversation);
    notify(`已分叉为「${conversation.title}」`, "success");
    await selectConversation(conversation.id);
  } catch (error) {
    notify(`分叉失败：${errorMessage(error)}`, "error");
  } finally {
    state.forking = false;
  }
}

export async function openTrace(runId: string | null = null): Promise<void> {
  const conversationId = state.currentId;
  if (!conversationId) return;
  state.traceOpen = true;
  state.traceRunId = runId;
  state.traceChildId = null;
  state.traceLoading = true;
  try {
    const trace = await api.trace(conversationId, runId);
    if (state.currentId === conversationId && state.traceRunId === runId) state.trace = trace;
  } catch (error) {
    notify(`读取执行轨迹失败：${errorMessage(error)}`, "error");
  } finally {
    state.traceLoading = false;
  }
}

export async function openSubagentTrace(childThreadId: string): Promise<void> {
  const conversationId = state.currentId;
  if (!conversationId) return;
  state.traceOpen = true;
  state.traceChildId = childThreadId;
  state.traceLoading = true;
  try {
    const trace = await api.subagentTrace(conversationId, childThreadId);
    if (state.currentId === conversationId && state.traceChildId === childThreadId) state.trace = trace;
  } catch (error) {
    notify(`读取子智能体轨迹失败：${errorMessage(error)}`, "error");
  } finally {
    state.traceLoading = false;
  }
}

export function closeTrace(): void {
  state.traceOpen = false;
}

export async function selectTraceRun(runId: string | null): Promise<void> {
  await openTrace(runId);
}

export async function sendMessage(rawText: string): Promise<boolean> {
  const content = rawText.trim();
  const attachmentIds = state.pendingAttachments.map((item) => item.id);
  if ((!content && attachmentIds.length === 0) || state.streaming) return false;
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
      const { conversation } = await api.createConversation({
        workspaceId,
        modelId,
        permissionMode: state.draftPermissionMode,
      });
      upsertConversation(conversation);
      state.currentId = conversation.id;
      conversationId = conversation.id;
      syncConversationUrl(conversation.id, "push");
      safeLocalSet("wa.lastConversation", conversation.id);
      persistConversation(conversation.id);
      selectGeneration += 1;
      state.threadDevices = [];
      void loadThreadDevices(conversation.id, selectGeneration);
    }
  } catch (error) {
    state.runError = errorMessage(error);
    return false;
  }

  const targetId = conversationId;
  const optimisticId = `local_user_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const attachmentsForMessage = [...state.pendingAttachments];
  state.messages.push({
    id: optimisticId,
    ordinal: 0,
    role: "user",
    content: content || "请查看我上传的附件。",
    runId: null,
    createdAt: new Date().toISOString(),
    usage: null,
    meta: null,
  });
  state.pendingAttachments = [];
  state.streaming = { runId: null, steps: [], startedAt: Date.now() };
  state.reconnecting = false;
  void attachmentsForMessage;

  try {
    const response = await api.sendMessage(targetId, content, modelId, attachmentIds);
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
      state.pendingAttachments = attachmentsForMessage;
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
