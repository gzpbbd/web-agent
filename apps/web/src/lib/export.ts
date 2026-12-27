import type { MessageDto } from "@web-agent/contracts";
import { formatFullTime } from "./time";

/** 把当前会话拼成 Markdown 文稿：用户/助手轮次 + 时间，方便归档与分享。 */
export function transcriptMarkdown(title: string, messages: MessageDto[]): string {
  const out: string[] = [`# ${title}`, ""];
  let assistantParts: string[] = [];
  let assistantTime = "";
  let assistantRun: string | null = null;

  const flushAssistant = (): void => {
    if (assistantParts.length === 0 && !assistantTime) return;
    out.push(`## 助手 · ${assistantTime}`, "");
    if (assistantParts.length > 0) out.push(assistantParts.join("\n\n"));
    out.push("");
    assistantParts = [];
    assistantTime = "";
    assistantRun = null;
  };

  for (const message of messages) {
    if (message.role === "user") {
      flushAssistant();
      out.push(`## 用户 · ${formatFullTime(message.createdAt)}`, "", message.content.trim(), "");
      continue;
    }
    if (message.role !== "assistant") continue;
    if (assistantRun === null) assistantTime = formatFullTime(message.createdAt);
    else if (message.runId !== assistantRun) flushAssistant();
    assistantRun = message.runId;
    const text = message.content.trim();
    if (text) assistantParts.push(text);
  }
  flushAssistant();
  return `${out.join("\n").trimEnd()}\n`;
}

export function downloadText(filename: string, content: string, mime = "text/markdown;charset=utf-8"): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
