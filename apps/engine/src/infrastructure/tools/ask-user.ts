import type { UserQuestionAnswer, UserQuestionItem, UserQuestionOption } from "@web-agent/contracts";
import type { ToolDefinition, ToolExecutionResult } from "../../domain/tools.ts";
import type { EngineStore } from "../persistence/store.ts";

export const ASK_USER_TOOL = "ask_user";

export interface AskUserToolOptions {
  /** How long the agent waits for the user's answer before giving up. */
  timeoutMs: number;
  pollMs?: number;
}

const MAX_QUESTIONS = 3;
const MAX_OPTIONS = 6;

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
 * Normalizes the model-supplied `questions` array into the stored shape.
 * Accepts `options` as plain strings or `{ label, description }`, and
 * `multiSelect` / `multi_select` (dsh's spelling) for multi-select.
 */
function parseQuestions(raw: unknown): { questions: UserQuestionItem[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: "questions 必须是非空数组（每项含 question，可选 id / header / options / multiSelect）" };
  }
  if (raw.length > MAX_QUESTIONS) {
    return { error: `一次最多提 ${MAX_QUESTIONS} 个问题` };
  }
  const questions: UserQuestionItem[] = [];
  const seen = new Set<string>();
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== "object") {
      return { error: `第 ${index + 1} 个问题格式不对` };
    }
    const record = item as Record<string, unknown>;
    const text = typeof record.question === "string" ? record.question.trim() : "";
    if (!text) {
      return { error: `第 ${index + 1} 个问题缺少 question` };
    }
    const rawId = typeof record.id === "string" ? record.id.trim() : "";
    const id = (rawId || `q${index + 1}`).slice(0, 64);
    if (seen.has(id)) {
      return { error: `问题 id 重复：${id}` };
    }
    seen.add(id);

    const options: UserQuestionOption[] = [];
    if (Array.isArray(record.options)) {
      for (const candidate of record.options) {
        let label = "";
        let description: string | undefined;
        if (typeof candidate === "string") {
          label = candidate.trim();
        } else if (candidate && typeof candidate === "object") {
          const option = candidate as Record<string, unknown>;
          label = typeof option.label === "string" ? option.label.trim() : "";
          description =
            typeof option.description === "string" && option.description.trim()
              ? option.description.trim().slice(0, 200)
              : undefined;
        }
        if (!label || options.some((entry) => entry.label === label)) continue;
        options.push(description ? { label: label.slice(0, 120), description } : { label: label.slice(0, 120) });
        if (options.length >= MAX_OPTIONS) break;
      }
    }

    const header =
      typeof record.header === "string" && record.header.trim() ? record.header.trim().slice(0, 40) : undefined;
    const multiSelect = record.multiSelect === true || record.multi_select === true;

    questions.push({
      id,
      question: text.slice(0, 1000),
      ...(header ? { header } : {}),
      ...(options.length ? { options } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
    });
  }
  return { questions };
}

/** One answer rendered as a model-facing line, e.g. "- 口味：川湘辣味（补充：不吃香菜）". */
function answerLine(question: UserQuestionItem, answer: UserQuestionAnswer | undefined): string {
  const label = question.header ?? question.question;
  const selected = answer?.selected ?? [];
  const custom = answer?.custom?.trim() ?? "";
  if (selected.length === 0 && !custom) return `- ${label}：未回答（用户跳过）`;
  const text = selected.length && custom ? `${selected.join("、")}（补充：${custom}）` : selected.join("、") || custom;
  return `- ${label}：${text}`;
}

function hasAnyAnswer(answers: UserQuestionAnswer[]): boolean {
  return answers.some((answer) => answer.selected.length > 0 || (answer.custom ?? "").trim().length > 0);
}

/**
 * `ask_user`: the agent asks the user 1–3 structured questions and blocks until
 * answered. The question lives in `engine_user_questions` (its own table and
 * `question.*` events) — no longer borrowed from the approval pipeline.
 */
export function buildAskUserTool(store: EngineStore, options: AskUserToolOptions): ToolDefinition {
  const pollMs = options.pollMs ?? 500;
  return {
    name: ASK_USER_TOOL,
    timeoutMs: options.timeoutMs + 5_000,
    description:
      "向用户提出 1–3 个问题并等待回答（阻塞当前运行）。只用于确实需要用户拍板、且无法从代码/文件/工具里查到的事：能自行合理假设的就先做；" +
      "有推荐方案时把它放第一个并加“（推荐）”。每题可给 2–4 个选项（label + 一句 description），用户总能自由输入“其他”。",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          maxItems: MAX_QUESTIONS,
          description: "要问用户的问题（优先 1 个，最多 3 个）",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "稳定 id（snake_case），用于把回答对回问题" },
              header: { type: "string", description: "短标题（12 字以内）" },
              question: { type: "string", description: "一句话说清要决定的点" },
              options: {
                type: "array",
                maxItems: MAX_OPTIONS,
                description: "可选答案（推荐项放第一个并加“（推荐）”）；不要放“其他”，界面自带自由输入",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string", description: "选项文字，也是回答值" },
                    description: { type: "string", description: "一句话说明影响 / 取舍" },
                  },
                  required: ["label"],
                },
              },
              multiSelect: { type: "boolean", description: "是否允许多选，默认单选" },
            },
            required: ["question"],
          },
        },
      },
      required: ["questions"],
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
      const parsed = parseQuestions(args.questions);
      if ("error" in parsed) {
        return {
          ok: false,
          content: `ask_user 参数不合法：${parsed.error}`,
          error: { code: "INVALID_ARGS", message: parsed.error },
        };
      }
      const questions = parsed.questions;

      const question = await store.createUserQuestion({
        runId: ctx.runId,
        threadId: ctx.threadId,
        questions,
      });
      await store.appendEvent(ctx.runId, {
        type: "question.requested",
        questionId: question.id,
        questions,
      });
      await store.recordAudit({
        runId: ctx.runId,
        threadId: ctx.threadId,
        actor: "system",
        action: "ask_user",
        toolName: ASK_USER_TOOL,
        args: { questionId: question.id, questions },
        decision: "ask",
        reason: "agent 向用户提问",
      });

      const deadline = Date.now() + options.timeoutMs;
      let current = await store.getUserQuestion(question.id);
      while (current?.status === "pending" && Date.now() < deadline && !ctx.signal.aborted) {
        try {
          await sleep(pollMs, ctx.signal);
        } catch {
          break;
        }
        current = await store.getUserQuestion(question.id);
      }

      if (!current || current.status === "pending") {
        const reason = ctx.signal.aborted ? "运行已取消" : "提问超时";
        await store.expireUserQuestion(question.id, reason);
        await store.appendEvent(ctx.runId, {
          type: "question.expired",
          questionId: question.id,
          reason,
        });
        if (ctx.signal.aborted) {
          return {
            ok: false,
            content: "运行已取消",
            error: { code: "ASK_USER_CANCELLED", message: "运行已取消" },
          };
        }
        return {
          ok: false,
          content: "等待用户回答超时。请基于已有信息继续，并在回答中说明你的假设。",
          error: { code: "ASK_USER_TIMEOUT", message: "用户未在规定时间内回答" },
        };
      }

      if (current.status === "expired") {
        return {
          ok: false,
          content: "等待用户回答超时。请基于已有信息继续，并在回答中说明你的假设。",
          error: { code: "ASK_USER_TIMEOUT", message: "用户未在规定时间内回答" },
        };
      }

      const answers = current.answers ?? [];
      if (current.status === "skipped" || !hasAnyAnswer(answers)) {
        await store.appendEvent(ctx.runId, { type: "question.skipped", questionId: question.id });
        await store.recordAudit({
          runId: ctx.runId,
          threadId: ctx.threadId,
          actor: "user",
          action: "ask_user.answered",
          toolName: ASK_USER_TOOL,
          args: { questionId: question.id },
          decision: "skipped",
          reason: null,
        });
        return {
          ok: true,
          content: "用户跳过了这些问题（没有回答）。请基于已有信息继续，并明确说明你采用的假设。",
        };
      }

      await store.appendEvent(ctx.runId, {
        type: "question.answered",
        questionId: question.id,
        answers,
      });
      await store.recordAudit({
        runId: ctx.runId,
        threadId: ctx.threadId,
        actor: "user",
        action: "ask_user.answered",
        toolName: ASK_USER_TOOL,
        args: { questionId: question.id, answers },
        decision: "answered",
        reason: null,
      });
      const lines = questions.map((item) => answerLine(item, answers.find((entry) => entry.id === item.id)));
      return { ok: true, content: `用户回答了你的问题：\n${lines.join("\n")}` };
    },
  };
}
