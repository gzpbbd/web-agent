import { randomUUID } from "node:crypto";
import type {
  ModelProvider,
  ModelStreamPart,
  ModelStreamRequest,
  ModelUsage,
} from "../../domain/model.ts";
import { estimatePromptTokens, makeUsage } from "./usage.ts";

const DEBOUNCE_REPLY = [
  "下面是一个带类型标注的 `debounce` 实现：",
  "",
  "```ts",
  "export function debounce<Args extends unknown[]>(",
  "  fn: (...args: Args) => void,",
  "  wait = 300,",
  ") {",
  "  let timer: ReturnType<typeof setTimeout> | undefined;",
  "",
  "  return (...args: Args) => {",
  "    if (timer !== undefined) clearTimeout(timer);",
  "    timer = setTimeout(() => fn(...args), wait);",
  "  };",
  "}",
  "```",
  "",
  "连续触发时只保留最后一次调用，等待 `wait` 毫秒后执行。",
  "如果需要 `leading`（立即执行一次）或返回 Promise，可以在这个骨架上继续补。",
].join("\n");

const GREETING_REPLY = [
  "你好，我是 **web-agent** 的通用助手。",
  "",
  "现在运行在 **本地演示模型** 上，所以回复由固定规则生成；把 `.env` 里的 `MODEL_PROVIDER` 改成 `openai` 并填好兼容接口后，就会切换成真实模型。",
  "",
  "你可以直接开始聊天，或者问我“现在几点了？”来看一次工具调用。",
].join("\n");

const CAPABILITY_REPLY = [
  "这一版先把“稳定地对话”做扎实了：",
  "",
  "- **多会话**：每个会话独立保存，刷新页面也能接着聊",
  "- **流式回复**：回复逐段出现在界面上",
  "- **工具循环**：内置只读工具 `get_current_time`，通过 ReAct 循环调用",
  "- **PostgreSQL 持久化**：管理端使用 `admin_` 前缀，引擎端使用 `engine_` 前缀",
  "- **可替换模型**：设置 `MODEL_PROVIDER=openai` 即可对接 OpenAI 兼容接口",
  "",
  "指定工作目录、MCP / Skill / 插件、权限、记忆和上下文压缩会按架构文档逐步加入。",
].join("\n");

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lastUserText(request: ModelStreamRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i];
    if (message?.role === "user") return message.content;
  }
  return "";
}

function toolResultAfterLastUser(request: ModelStreamRequest): string | null {
  let lastUser = -1;
  for (let i = 0; i < request.messages.length; i += 1) {
    if (request.messages[i]?.role === "user") lastUser = i;
  }
  if (lastUser < 0) return null;
  for (let i = request.messages.length - 1; i > lastUser; i -= 1) {
    const message = request.messages[i];
    if (message?.role === "tool" && message.name === "get_current_time") {
      return message.content;
    }
  }
  return null;
}

function wantsTime(text: string): boolean {
  return /(几点|现在.*(时间|日期|星期)|今天.*(几号|星期|日期)|当前时间|what time|current time)/i.test(
    text,
  );
}

function timeAnswer(toolContent: string): string {
  try {
    const data = JSON.parse(toolContent) as {
      local?: string;
      timeZone?: string;
      localIso?: string;
    };
    return [
      `现在是 **${data.local ?? data.localIso ?? "未知时间"}**（时区：\`${data.timeZone ?? "Asia/Shanghai"}\`）。`,
      "",
      "这个结果来自内置只读工具 `get_current_time`：模型先发起工具调用，拿到返回值后再把结果讲给你听。",
    ].join("\n");
  } catch {
    return `我调用了时间工具，但它返回了无法解析的内容：${toolContent.slice(0, 120)}`;
  }
}

function pickReply(userText: string): string {
  const text = userText.trim();
  if (/^(你好|您好|嗨|哈喽|hi|hello|hey|在吗)[!！。.?\s]*$/i.test(text)) {
    return GREETING_REPLY;
  }
  if (/(你能做什么|你会什么|你是谁|介绍一下你|介绍你自己|有哪些功能|帮助)/.test(text)) {
    return CAPABILITY_REPLY;
  }
  if (/(防抖|debounce)/i.test(text)) {
    return DEBOUNCE_REPLY;
  }

  const excerpt = text.length > 180 ? `${text.slice(0, 180)}…` : text;
  const quoted = excerpt
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
  return [
    "我收到了你的消息：",
    "",
    quoted,
    "",
    "当前是本地演示模式，我还没有真正的语言理解能力。要获得真实的回答，请在 `.env` 中配置 OpenAI 兼容模型：`MODEL_PROVIDER=openai`、`MODEL_BASE_URL`、`MODEL_API_KEY`、`MODEL_NAME`。",
    "",
    "流式输出、工具循环和数据库持久化都已经在工作，切换模型不需要改代码。",
  ].join("\n");
}

/**
 * Zero-dependency deterministic model used for local development and tests.
 * It still speaks the same streaming protocol as a real model.
 */
export class DemoModelProvider implements ModelProvider {
  readonly key = "demo";
  readonly label = "本地演示模型";
  readonly model = "web-agent-demo";
  readonly demoMode = true;

  constructor(private readonly streamDelayMs = 18) {}

  async *stream(request: ModelStreamRequest): AsyncIterable<ModelStreamPart> {
    const userText = lastUserText(request);
    const toolContent = toolResultAfterLastUser(request);
    const promptTokens = estimatePromptTokens(request.messages);

    if (wantsTime(userText) && toolContent === null) {
      const toolAvailable = request.tools.some((tool) => tool.name === "get_current_time");
      if (toolAvailable) {
        if (request.signal.aborted) throw new DOMException("Aborted", "AbortError");
        yield {
          type: "tool_call",
          id: `call_${randomUUID().slice(0, 12)}`,
          name: "get_current_time",
          arguments: JSON.stringify({ timezone: "Asia/Shanghai" }),
        };
        yield { type: "usage", usage: makeUsage(promptTokens, 12) };
        yield { type: "done", finishReason: "tool_calls" };
        return;
      }
    }

    const answer =
      wantsTime(userText) && toolContent !== null
        ? timeAnswer(toolContent)
        : pickReply(userText);

    const completionTokens = Math.max(1, Math.ceil(answer.length / 2));
    const usage: ModelUsage = makeUsage(promptTokens, completionTokens);

    // Stream a few code points at a time so the UI shows real incremental text.
    const chars = Array.from(answer);
    const chunkSize = 3;
    for (let i = 0; i < chars.length; i += chunkSize) {
      if (request.signal.aborted) throw new DOMException("Aborted", "AbortError");
      yield { type: "text_delta", delta: chars.slice(i, i + chunkSize).join("") };
      if (this.streamDelayMs > 0) await delay(this.streamDelayMs);
    }
    yield { type: "usage", usage };
    yield { type: "done", finishReason: "stop" };
  }
}
