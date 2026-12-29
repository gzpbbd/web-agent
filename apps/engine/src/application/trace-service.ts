import type {
  ConversationTraceDto,
  LlmMessageLike,
  LlmRequestPreview,
  MessageDto,
  RunDto,
} from "@web-agent/contracts";
import { buildContextMessage, buildSystemPrompt } from "../domain/system-prompt.ts";
import type { ModelToolSpec } from "../domain/model.ts";
import type {
  EngineStore,
  RunRecord,
  ThreadRecord,
} from "../infrastructure/persistence/store.ts";

function toRunDto(run: RunRecord): RunDto {
  return {
    id: run.id,
    threadId: run.threadId,
    status: run.status,
    error: run.error,
    usage: run.usage,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    permissionMode: run.permissionMode,
  };
}

/** DB message → OpenAI-compatible chat message (same mapping the worker sends). */
function toLlmMessage(message: MessageDto): LlmMessageLike | null {
  if (message.role === "tool") {
    if (!message.toolCallId) return null;
    return {
      role: "tool",
      content: message.content,
      tool_call_id: message.toolCallId,
      ...(message.name ? { name: message.name } : {}),
    };
  }
  if (message.role === "assistant" && message.toolCalls?.length) {
    return {
      role: "assistant",
      content: message.content,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function" as const,
        function: { name: call.name, arguments: call.arguments },
      })),
      ...(message.meta?.reasoning ? { reasoning_content: message.meta.reasoning } : {}),
    };
  }
  if (message.role === "assistant" && message.meta?.reasoning) {
    return {
      role: "assistant",
      content: message.content,
      reasoning_content: message.meta.reasoning,
    };
  }
  return { role: message.role, content: message.content };
}

/**
 * Builds the execution trace of one conversation: runs, full message history
 * (with tool steps), the selected run's events, recorded LLM HTTP bodies and
 * the subagents it spawned. The last model request is returned in OpenAI
 * chat format so the UI can export it as a request body or a curl command.
 *
 * When HTTP logging is off the request is reconstructed from the stored
 * messages: system prompt + context + the history that preceded the run.
 * Reconstruction is an approximation (no memories, same stable prompt) and is
 * labelled as such.
 */
export class TraceService {
  constructor(
    private readonly store: EngineStore,
    /** 本进程注册的工具：重建请求体时填进 tools，导出的 JSON 才是可回放的完整请求。 */
    private readonly toolSpecs: readonly ModelToolSpec[] = [],
  ) {}

  async build(threadId: string, runId?: string | null): Promise<ConversationTraceDto | null> {
    const thread = await this.store.getThread(threadId);
    if (!thread) return null;
    const runs = await this.store.listRuns(threadId);
    const selected =
      (runId ? runs.find((run) => run.id === runId) : undefined) ?? runs.at(-1) ?? null;

    const [messages, devices, children, httpLogs] = await Promise.all([
      this.store.listMessages(threadId, { includeToolSteps: true }),
      this.store.listThreadDevices(threadId),
      this.store.listChildThreads(threadId),
      selected ? this.store.listHttpLogsForRun(selected.id) : Promise.resolve([]),
    ]);

    const rawEvents = selected ? await this.store.listEventsAfter(selected.id, 0, 5000) : [];
    const events = rawEvents.filter((item) => item.event.type !== "message.delta").map((item) => item.event);
    const deltaEventCount = rawEvents.length - events.length;

    const childRuns = await Promise.all(
      children.map(async (child) => ({
        child,
        run: await this.store.findLatestRun(child.id),
      })),
    );

    const primary = devices.find((device) => device.isPrimary) ?? devices[0];
    const deviceTargets = devices.map((device) => ({
      id: device.deviceId,
      name: device.deviceName,
      platform: device.devicePlatform,
      workspacePath: device.workspacePath,
    }));

    return {
      threadId,
      parentThreadId: thread.parentThreadId,
      runId: selected?.id ?? null,
      agentLabel: thread.agentLabel,
      permissionMode: selected?.permissionMode ?? "auto",
      plan: thread.plan,
      compactionSummary: thread.compactionSummary,
      compactedThroughOrdinal: thread.compactedThroughOrdinal,
      runs: runs.map(toRunDto),
      messages,
      events,
      deltaEventCount,
      httpLogs,
      children: childRuns.map(({ child, run }) => ({
        threadId: child.id,
        label: child.agentLabel,
        runId: run?.id ?? null,
        status: run?.status ?? null,
      })),
      llmRequest: this.llmRequest(selected, messages, httpLogs, thread, deviceTargets, primary?.deviceId),
    };
  }

  private llmRequest(
    run: RunRecord | null,
    messages: MessageDto[],
    httpLogs: ConversationTraceDto["httpLogs"],
    thread: ThreadRecord,
    devices: readonly { id: string; name: string; platform: string | null; workspacePath: string }[],
    primaryDeviceId: string | undefined,
  ): LlmRequestPreview | null {
    if (!run) return null;
    const lastWithBody = [...httpLogs].reverse().find((log) => log.requestBody);
    if (lastWithBody?.requestBody) {
      try {
        const parsed = JSON.parse(lastWithBody.requestBody) as {
          model?: string;
          messages?: LlmMessageLike[];
          tools?: unknown[];
        };
        return {
          source: "http-log",
          logId: lastWithBody.id,
          url: lastWithBody.url,
          model: parsed.model ?? run.modelConfig.model,
          messages: parsed.messages ?? [],
          tools: parsed.tools ?? [],
        };
      } catch {
        // Truncated body: fall through to reconstruction.
      }
    }

    const firstRunOrdinal = messages.find((message) => message.runId === run.id)?.ordinal ?? Infinity;
    const history = messages
      .filter((message) => message.ordinal < firstRunOrdinal)
      .map(toLlmMessage)
      .filter((message): message is LlmMessageLike => message !== null);
    const context = buildContextMessage({
      conversationSummary: thread.compactionSummary,
      plan: thread.plan,
      permissionMode: run.permissionMode,
    });
    const system = buildSystemPrompt({
      workspacePath: thread.workspacePath,
      platform: process.platform,
      devices,
      primaryDeviceId,
      agentLabel: thread.agentLabel,
    });
    return {
      source: "reconstructed",
      url: `${run.modelConfig.baseUrl.replace(/\/+$/, "")}/chat/completions`,
      model: run.modelConfig.model,
      messages: [{ role: "system", content: system }, ...(context ? [context] : []), ...history],
      tools: this.toolSpecs.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      })),
    };
  }
}
