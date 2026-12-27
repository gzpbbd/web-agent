import type { PermissionMode } from "@web-agent/contracts";

export type ToolRisk = "read" | "plan" | "write" | "shell" | "network";

export interface PermissionDecision {
  action: "allow" | "deny" | "ask";
  reason: string;
}

/**
 * Commands that can destroy the host or the user's work. They are denied in
 * auto/manual mode; full-access bypasses policy because the user explicitly
 * chose no guardrails.
 */
const DANGEROUS_COMMAND_PATTERNS: RegExp[] = [
  /\brm\s+(-[a-z]*[rf][a-z]*\s+)+\/(\s|$)/i,
  /\brm\s+(-[a-z]*[rf][a-z]*\s+)+\/\*/i,
  /\bmkfs(\.\w+)?\b/i,
  /\bdd\s+if=/i,
  /\b(shutdown|reboot|halt|poweroff)\b/i,
  /\bformat\s+[a-z]:/i,
  /\b(del|rmdir)\s+\/[sq]\b.*\s+c:\\?/i,
  />\s*\/dev\/(sd|nvme|hd|disk)/i,
  /\bchmod\s+(-R\s+)?[0-7]{3,4}\s+\//i,
  /:\(\)\s*\{\s*:\|:&\s*\};:/,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\bgit\s+checkout\s+--\s+\./i,
];

export function isDangerousCommand(command: string): boolean {
  return DANGEROUS_COMMAND_PATTERNS.some((pattern) => pattern.test(command));
}

const READ_TOOLS = new Set([
  "read_file",
  "search_files",
  "glob",
  "grep",
  "read_tool_output",
  "search_memories",
  "skill",
  "schedule_list",
]);
// Orchestration tools run without approval: subagents inherit the parent's
// permission mode, so every write they make is still gated by the same policy.
const PLAN_TOOLS = new Set([
  "todo_write",
  "ask_user",
  "spawn_agent",
  "wait_agent",
  "send_input",
  "close_agent",
]);
const NETWORK_TOOLS = new Set(["web_fetch"]);

export function classifyToolRisk(toolName: string, args: Record<string, unknown>): ToolRisk {
  if (READ_TOOLS.has(toolName)) return "read";
  if (PLAN_TOOLS.has(toolName)) return "plan";
  if (toolName === "run_shell") return "shell";
  if (NETWORK_TOOLS.has(toolName)) return "network";
  if (toolName.startsWith("mcp__")) return "network";
  void args;
  return "write";
}

/**
 * full-access: no approvals, policy disabled.
 * auto: read/plan auto; safe writes auto; dangerous shell denied.
 * manual: read/plan auto; every other tool asks; dangerous shell denied.
 */
export function decidePermission(
  mode: PermissionMode,
  toolName: string,
  args: Record<string, unknown>,
): PermissionDecision {
  if (mode === "full-access") {
    return { action: "allow", reason: "完全访问模式" };
  }
  const risk = classifyToolRisk(toolName, args);
  if (risk === "read" || risk === "plan") {
    return { action: "allow", reason: risk === "read" ? "只读工具" : "计划工具" };
  }
  if (risk === "shell") {
    const command = typeof args.command === "string" ? args.command : "";
    if (isDangerousCommand(command)) {
      return { action: "deny", reason: "危险命令，策略禁止执行" };
    }
    if (mode === "auto") return { action: "allow", reason: "自动审批：安全命令" };
    return { action: "ask", reason: "手动审批：命令需要确认" };
  }
  if (mode === "auto") {
    return { action: "allow", reason: "自动审批：工作区内写操作" };
  }
  return { action: "ask", reason: "手动审批：写入/网络操作需要确认" };
}

export function summarizeArgs(args: Record<string, unknown>, maxChars = 500): string {
  try {
    const text = JSON.stringify(args, null, 2);
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
  } catch {
    return String(args);
  }
}
