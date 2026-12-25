import type { ToolDefinition, ToolExecutionResult } from "../../domain/tools.ts";
import type { EngineStore } from "../persistence/store.ts";

export const ASK_USER_TOOL = "ask_user";

export interface AskUserToolOptions {
  /** How long the agent waits for the user's answer before giving up. */
  timeoutMs: number;
  pollMs?: number;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * `ask_user`: the agent asks the user a question and blocks until answered.
 *
 * The question is stored as a pending row in `engine_approvals` (risk
 * "question") so the existing approval dialog / polling pipeline carries it:
 * approve + reason = the answer, deny = the user skipped the question.
 */
export function buildAskUserTool(store: EngineStore, options: AskUserToolOptions): ToolDefinition {
  const pollMs = options.pollMs ?? 500;
  return {
    name: ASK_USER_TOOL,
    timeoutMs: options.timeoutMs + 5_000,
    description:
      "向用户提一个问题并等待回答，用于必须由用户决定的取舍或缺失信息。问题要具体，可给 2–4 个候选选项；能用工具查到的事情不要问用户。",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "要问用户的问题（一句话说清背景和要决定的点）" },
        options: {
          type: "array",
          items: { type: "string" },
          maxItems: 6,
          description: "可选：候选答案列表，用户可以直接选或自由回复",
        },
      },
      required: ["question"],
      additionalProperties: false,
    },
    async execute(args, ctx): Promise<ToolExecutionResult> {
      const thread = await store.getThread(ctx.threadId);
      if (thread?.parentThreadId) {
        return {
          ok: false,
          content: "子智能体不能向用户提问。请在最终报告中列出需要用户决定的问题，然后结束。",
          error: { code: "ASK_USER_FORBIDDEN", message: "子智能体不能向用户提问" },
        };
      }
      const question = typeof args.question === "string" ? args.question.trim() : "";
      if (!question) {
        return { ok: false, content: "question 不能为空", error: { code: "INVALID_ARGS", message: "question 不能为空" } };
      }
      const choices = Array.isArray(args.options)
        ? args.options
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter(Boolean)
            .slice(0, 6)
        : [];

      const approval = await store.createApproval({
        runId: ctx.runId,
        threadId: ctx.threadId,
        toolName: ASK_USER_TOOL,
        args: { question, options: choices },
        risk: "question",
      });
      await store.appendEvent(ctx.runId, {
        type: "approval.requested",
        approvalId: approval.id,
        toolName: ASK_USER_TOOL,
        args: { question, options: choices },
        risk: "question",
      });
      await store.recordAudit({
        runId: ctx.runId,
        threadId: ctx.threadId,
        actor: "system",
        action: "ask_user",
        toolName: ASK_USER_TOOL,
        args: { question, options: choices },
        decision: "ask",
        reason: "agent 向用户提问",
      });

      const deadline = Date.now() + options.timeoutMs;
      let current = await store.getApproval(approval.id);
      while (current?.status === "pending" && Date.now() < deadline && !ctx.signal.aborted) {
        try {
          await sleep(pollMs, ctx.signal);
        } catch {
          break;
        }
        current = await store.getApproval(approval.id);
      }

      if (!current || current.status === "pending") {
        await store.expireApproval(approval.id, ctx.signal.aborted ? "运行已取消" : "提问超时");
        await store.appendEvent(ctx.runId, {
          type: "approval.decided",
          approvalId: approval.id,
          approved: false,
          reason: "提问超时",
        });
        return {
          ok: false,
          content: ctx.signal.aborted ? "运行已取消" : "等待用户回答超时。请基于已有信息继续，并在回答中说明你的假设。",
          error: { code: "ASK_USER_TIMEOUT", message: "用户未在规定时间内回答" },
        };
      }

      const approved = current.status === "approved";
      await store.appendEvent(ctx.runId, {
        type: "approval.decided",
        approvalId: approval.id,
        approved,
        reason: current.reason,
      });
      await store.recordAudit({
        runId: ctx.runId,
        threadId: ctx.threadId,
        actor: "user",
        action: "ask_user.answered",
        toolName: ASK_USER_TOOL,
        args: { question, options: choices },
        decision: approved ? "answered" : "skipped",
        reason: current.reason,
      });
      const answer = current.reason?.trim();
      if (approved) {
        return { ok: true, content: answer ? `用户的回答：${answer}` : "用户同意继续（未提供额外说明）。" };
      }
      return {
        ok: true,
        content: answer
          ? `用户没有直接回答，而是回复：${answer}`
          : "用户跳过了这个问题。请基于已有信息继续，并明确说明你采用的假设。",
      };
    },
  };
}
