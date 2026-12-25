import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs, existsSync, realpathSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import path from "node:path";
import type {
  ToolContext,
  ToolDefinition,
  ToolExecutionResult,
} from "../../domain/tools.ts";
import { ToolError } from "../../domain/tools.ts";
import { applyPatch } from "./apply-patch.ts";

// Re-exported for the Runner, which executes these tools without a registry.
export { ToolError };

const MAX_READ_CHARS = 30_000;
const MAX_READ_FILE_BYTES = 2_000_000;
const MAX_SEARCH_FILE_BYTES = 512_000;
const MAX_SEARCH_RESULTS = 60;
const MAX_SHELL_OUTPUT = 20_000;
const SHELL_TIMEOUT_MS = 30_000;
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".cache",
  "coverage",
  ".local-artifacts",
]);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clampInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), min), max);
}

/**
 * Returns the real workspace root, or throws WORKSPACE_MISSING when the
 * directory is gone. Node reports a missing `cwd` as `spawn <cmd> ENOENT`,
 * which looks like a missing shell; every tool goes through this check so the
 * model sees the real cause instead.
 */
function workspaceRoot(workspacePath: string): string {
  const root = path.resolve(workspacePath);
  try {
    if (!statSync(root).isDirectory()) {
      throw new ToolError("WORKSPACE_MISSING", `工作区路径不是目录：${root}`);
    }
    return realpathSync.native(root);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError(
      "WORKSPACE_MISSING",
      `工作区目录不存在：${root}（目录可能已被删除或移动；请检查工作区路径，或重新创建该目录）`,
    );
  }
}

/** Resolves a path and refuses anything outside the workspace root. */
export function resolveInsideWorkspace(workspacePath: string, relativePath: string): string {
  const root = workspaceRoot(workspacePath);
  const target = path.resolve(root, relativePath);
  // Resolve symlinks on the deepest existing ancestor, then re-append the
  // not-yet-created tail. This blocks symlink escapes that a plain prefix
  // check would miss.
  let existing = target;
  const tail: string[] = [];
  while (!existsSync(existing)) {
    tail.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  const realExisting = realpathSync.native(existing);
  const realTarget = tail.length === 0 ? realExisting : path.join(realExisting, ...tail);
  const relative = path.relative(root, realTarget);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ToolError("PATH_OUTSIDE_WORKSPACE", "路径必须位于当前工作区内");
  }
  return realTarget;
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function textResult(ok: boolean, content: string): ToolExecutionResult {
  return { ok, content };
}

async function* walkFiles(
  root: string,
  directory: string,
): AsyncGenerator<{ absolute: string; relative: string }> {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walkFiles(root, absolute);
    } else if (entry.isFile()) {
      yield { absolute, relative: toPosix(path.relative(root, absolute)) };
    }
  }
}

/* ------------------------------------------------------------------ */
/*  read_file                                                          */
/* ------------------------------------------------------------------ */

const readFile: ToolDefinition = {
  name: "read_file",
  readOnly: true,
  timeoutMs: 15_000,
  description:
    "读取当前工作区内的文本文件，返回带行号的内容。可以只读取一段行范围（start_line 从 1 开始）。",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对工作区的文件路径，例如 src/index.ts" },
      start_line: { type: "integer", minimum: 1, description: "起始行号，默认 1" },
      limit: { type: "integer", minimum: 1, maximum: 2000, description: "最多读取多少行，默认 400" },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    try {
      const relativePath = typeof args.path === "string" ? args.path.trim() : "";
      if (!relativePath) return textResult(false, "path 不能为空");
      const absolute = resolveInsideWorkspace(ctx.workspacePath, relativePath);
      const stat = await fs.stat(absolute);
      if (!stat.isFile()) return textResult(false, `不是文件：${relativePath}`);
      if (stat.size > MAX_READ_FILE_BYTES) {
        return textResult(false, `文件过大（${stat.size} 字节），请使用 search_files 或 shell 定位内容`);
      }
      const raw = await fs.readFile(absolute, "utf8");
      const lines = raw.split(/\r?\n/);
      const start = clampInteger(args.start_line, 1, 1, Math.max(lines.length, 1));
      const limit = clampInteger(args.limit, 400, 1, 2000);
      const slice = lines.slice(start - 1, start - 1 + limit);
      const numbered = slice
        .map((line, index) => `${String(start + index).padStart(4, " ")} | ${line}`)
        .join("\n");
      let content = numbered.slice(0, MAX_READ_CHARS);
      if (numbered.length > MAX_READ_CHARS) {
        content += "\n\n[内容过长，已截断；请缩小 start_line / limit 范围]";
      }
      const shownEnd = start + slice.length - 1;
      if (shownEnd < lines.length) {
        content += `\n\n[已显示第 ${start}-${shownEnd} 行，共 ${lines.length} 行]`;
      }
      return textResult(true, content);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      return textResult(false, `读取失败：${messageOf(error)}`);
    }
  },
};

/* ------------------------------------------------------------------ */
/*  write_file                                                         */
/* ------------------------------------------------------------------ */

const writeFile: ToolDefinition = {
  name: "write_file",
  timeoutMs: 15_000,
  description:
    "在当前工作区内创建或覆盖一个文本文件（自动创建父目录）。append 为 true 时追加到文件末尾。",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对工作区的文件路径" },
      content: { type: "string", description: "要写入的文本内容" },
      append: { type: "boolean", description: "是否追加，默认 false（覆盖）" },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    try {
      const relativePath = typeof args.path === "string" ? args.path.trim() : "";
      if (!relativePath) return textResult(false, "path 不能为空");
      if (typeof args.content !== "string") return textResult(false, "content 必须是字符串");
      const absolute = resolveInsideWorkspace(ctx.workspacePath, relativePath);
      await fs.mkdir(path.dirname(absolute), { recursive: true });
      if (args.append === true) {
        await fs.appendFile(absolute, args.content, "utf8");
      } else {
        await fs.writeFile(absolute, args.content, "utf8");
      }
      // Relative to the real workspace root: if the workspace path is a symlink
      // (e.g. /tmp → /private/tmp on macOS), resolving against the raw path would
      // print "../../private/tmp/..." for a file that is inside the workspace.
      return textResult(
        true,
        `已${args.append === true ? "追加" : "写入"} ${toPosix(path.relative(workspaceRoot(ctx.workspacePath), absolute))}（${Buffer.byteLength(args.content, "utf8")} 字节）`,
      );
    } catch (error) {
      if (error instanceof ToolError) throw error;
      return textResult(false, `写入失败：${messageOf(error)}`);
    }
  },
};

/* ------------------------------------------------------------------ */
/*  edit_file                                                          */
/* ------------------------------------------------------------------ */

const editFile: ToolDefinition = {
  name: "edit_file",
  timeoutMs: 15_000,
  description:
    "用精确字符串替换修改文件。old_string 必须在文件中唯一（多处请用 replace_all）；修改前先 read_file 确认内容。适合小范围精确修改，多文件/多段修改用 apply_patch。",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对工作区的文件路径" },
      old_string: { type: "string", description: "要被替换的原文（必须精确匹配，含空白/缩进）" },
      new_string: { type: "string", description: "替换后的文本；可为空表示删除" },
      replace_all: { type: "boolean", description: "是否替换所有匹配，默认 false" },
    },
    required: ["path", "old_string", "new_string"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    try {
      const relativePath = typeof args.path === "string" ? args.path.trim() : "";
      const oldString = typeof args.old_string === "string" ? args.old_string : "";
      const newString = typeof args.new_string === "string" ? args.new_string : "";
      if (!relativePath) return textResult(false, "path 不能为空");
      if (!oldString) return textResult(false, "old_string 不能为空");
      const replaceAll = args.replace_all === true;
      const absolute = resolveInsideWorkspace(ctx.workspacePath, relativePath);
      const content = await fs.readFile(absolute, "utf8");
      const occurrences = content.split(oldString).length - 1;
      if (occurrences === 0) {
        throw new ToolError(
          "EDIT_NOT_FOUND",
          `未找到 old_string。请先 read_file 确认 ${relativePath} 的当前内容与空白/缩进`,
        );
      }
      if (occurrences > 1 && !replaceAll) {
        throw new ToolError(
          "EDIT_AMBIGUOUS",
          `old_string 在 ${relativePath} 中出现 ${occurrences} 处；请提供更唯一的上下文，或设置 replace_all=true`,
        );
      }
      const next = replaceAll
        ? content.split(oldString).join(newString)
        : content.replace(oldString, newString);
      await fs.writeFile(absolute, next, "utf8");
      const lines = next.split(/\r?\n/).length;
      return textResult(
        true,
        `已修改 ${relativePath}：替换 ${replaceAll ? occurrences : 1} 处，文件现在 ${lines} 行`,
      );
    } catch (error) {
      if (error instanceof ToolError) throw error;
      return textResult(false, `修改失败：${messageOf(error)}`);
    }
  },
};

/* ------------------------------------------------------------------ */
/*  search_files                                                       */
/* ------------------------------------------------------------------ */

const searchFiles: ToolDefinition = {
  name: "search_files",
  readOnly: true,
  timeoutMs: 30_000,
  description:
    "在当前工作区内搜索文件名和文本内容（不区分大小写的子串匹配），返回相对路径、行号和匹配行。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "要搜索的关键词" },
      path: { type: "string", description: "限定搜索的子目录（相对工作区），默认整个工作区" },
      max_results: { type: "integer", minimum: 1, maximum: 200, description: "最多返回多少条，默认 40" },
    },
    required: ["query"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    try {
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      if (!query) return textResult(false, "query 不能为空");
      const root = workspaceRoot(ctx.workspacePath);
      const searchRoot =
        typeof args.path === "string" && args.path.trim()
          ? resolveInsideWorkspace(root, args.path.trim())
          : root;
      const stat = await fs.stat(searchRoot);
      if (!stat.isDirectory()) return textResult(false, `不是目录：${args.path}`);

      const limit = clampInteger(args.max_results, 40, 1, 200);
      const results: string[] = [];
      outer: for await (const file of walkFiles(root, searchRoot)) {
        if (file.relative.toLowerCase().includes(query)) {
          results.push(`${file.relative}  [文件名匹配]`);
          if (results.length >= limit) break;
        }
        const fileStat = await fs.stat(file.absolute).catch(() => null);
        if (!fileStat || fileStat.size > MAX_SEARCH_FILE_BYTES) continue;
        const raw = await fs.readFile(file.absolute).catch(() => null);
        if (!raw || raw.includes(0)) continue;
        const lines = raw.toString("utf8").split(/\r?\n/);
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index]!;
          if (line.toLowerCase().includes(query)) {
            results.push(`${file.relative}:${index + 1}: ${line.trim().slice(0, 240)}`);
            if (results.length >= limit) break outer;
          }
        }
      }
      if (results.length === 0) return textResult(true, `没有找到与「${args.query}」匹配的文件或内容`);
      const suffix = results.length >= limit ? `\n[已达到上限 ${limit} 条]` : "";
      return textResult(true, results.join("\n") + suffix);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      return textResult(false, `搜索失败：${messageOf(error)}`);
    }
  },
};

/* ------------------------------------------------------------------ */
/*  glob                                                               */
/* ------------------------------------------------------------------ */

const glob: ToolDefinition = {
  name: "glob",
  readOnly: true,
  timeoutMs: 15_000,
  description:
    "按 glob 模式查找工作区文件（如 **/*.ts、src/**/*.vue），返回相对路径列表。适合先定位文件再读取。",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "glob 模式，例如 **/*.ts 或 src/**/*.vue" },
      path: { type: "string", description: "限定搜索的子目录（相对工作区），默认整个工作区" },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    try {
      const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
      if (!pattern) return textResult(false, "pattern 不能为空");
      const root = workspaceRoot(ctx.workspacePath);
      const searchRoot =
        typeof args.path === "string" && args.path.trim()
          ? resolveInsideWorkspace(root, args.path.trim())
          : root;
      const stat = await fs.stat(searchRoot);
      if (!stat.isDirectory()) return textResult(false, `不是目录：${args.path}`);
      const results: string[] = [];
      for await (const file of walkFiles(root, searchRoot)) {
        if (path.matchesGlob(file.relative, pattern)) {
          results.push(file.relative);
          if (results.length >= 200) break;
        }
      }
      if (results.length === 0) return textResult(true, `没有匹配 ${pattern} 的文件`);
      const suffix = results.length >= 200 ? "\n[已达到上限 200 条]" : "";
      return textResult(true, results.join("\n") + suffix);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      return textResult(false, `查找失败：${messageOf(error)}`);
    }
  },
};

/* ------------------------------------------------------------------ */
/*  grep                                                               */
/* ------------------------------------------------------------------ */

const grep: ToolDefinition = {
  name: "grep",
  readOnly: true,
  timeoutMs: 30_000,
  description:
    "用正则表达式搜索工作区文本文件内容，返回 path:line: text。适合精确定位代码、配置或日志。",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "正则表达式" },
      path: { type: "string", description: "限定搜索的子目录（相对工作区），默认整个工作区" },
      case_sensitive: { type: "boolean", description: "是否区分大小写，默认 true" },
      max_results: { type: "integer", minimum: 1, maximum: 200, description: "最多返回多少条，默认 100" },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    try {
      const patternText = typeof args.pattern === "string" ? args.pattern : "";
      if (!patternText) return textResult(false, "pattern 不能为空");
      const flags = args.case_sensitive === false ? "i" : "";
      let regex: RegExp;
      try {
        regex = new RegExp(patternText, flags);
      } catch {
        throw new ToolError("INVALID_REGEX", `正则表达式不合法：${patternText}`);
      }
      const root = workspaceRoot(ctx.workspacePath);
      const searchRoot =
        typeof args.path === "string" && args.path.trim()
          ? resolveInsideWorkspace(root, args.path.trim())
          : root;
      const stat = await fs.stat(searchRoot);
      if (!stat.isDirectory()) return textResult(false, `不是目录：${args.path}`);
      const limit = clampInteger(args.max_results, 100, 1, 200);
      const results: string[] = [];
      outer: for await (const file of walkFiles(root, searchRoot)) {
        const fileStat = await fs.stat(file.absolute).catch(() => null);
        if (!fileStat || fileStat.size > MAX_SEARCH_FILE_BYTES) continue;
        const raw = await fs.readFile(file.absolute).catch(() => null);
        if (!raw || raw.includes(0)) continue;
        const lines = raw.toString("utf8").split(/\r?\n/);
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index]!;
          if (regex.test(line)) {
            results.push(`${file.relative}:${index + 1}: ${line.trim().slice(0, 240)}`);
            if (results.length >= limit) break outer;
          }
        }
      }
      if (results.length === 0) return textResult(true, `没有匹配 /${patternText}/ 的内容`);
      const suffix = results.length >= limit ? `\n[已达到上限 ${limit} 条]` : "";
      return textResult(true, results.join("\n") + suffix);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      return textResult(false, `搜索失败：${messageOf(error)}`);
    }
  },
};

/* ------------------------------------------------------------------ */
/*  run_shell（前台命令 + 后台进程）                                    */
/* ------------------------------------------------------------------ */

const MAX_SHELL_TIMEOUT_MS = 120_000;
const MAX_BACKGROUND_PROCESSES = 16;
const BACKGROUND_TTL_MS = 60 * 60_000;
const FINISHED_PROCESS_RETENTION_MS = 10 * 60_000;
const MAX_PROCESS_BUFFER_CHARS = 64_000;
const MAX_PROCESS_WAIT_MS = 30_000;

interface ShellProcess {
  id: string;
  threadId: string;
  runId: string;
  command: string;
  cwd: string;
  child: ChildProcess;
  stdout: string;
  stderr: string;
  /** Output beyond this was dropped because the buffer was full. */
  truncated: boolean;
  /** Read cursors: read_process returns only output since the last read. */
  readOut: number;
  readErr: number;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  spawnError: string | null;
  startedAt: number;
  finishedAt: number | null;
}

/**
 * Background shells started with run_shell(background=true), keyed by a random
 * id. They live in the executing process (engine host or Runner) and outlive
 * the run that started them, so a dev server stays up for the user until it is
 * killed, expires (TTL) or the process exits. The id is only meaningful to the
 * process that spawned it, which is also the only one that can read its pipes.
 */
const backgroundProcesses = new Map<string, ShellProcess>();

function killTree(child: ChildProcess): void {
  if (child.exitCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    }).on("error", () => undefined);
    return;
  }
  child.kill("SIGKILL");
}

function truncateOutput(value: string): { text: string; truncated: boolean } {
  if (value.length <= MAX_SHELL_OUTPUT) return { text: value, truncated: false };
  return { text: `${value.slice(0, MAX_SHELL_OUTPUT)}\n[输出过长，已截断]`, truncated: true };
}

function appendBounded(record: ShellProcess, stream: "stdout" | "stderr", chunk: string): void {
  const current = record[stream];
  if (current.length >= MAX_PROCESS_BUFFER_CHARS) {
    record.truncated = true;
    return;
  }
  record[stream] = current + chunk.slice(0, MAX_PROCESS_BUFFER_CHARS - current.length);
}

interface ShellHandlers {
  onStdout(chunk: Buffer): void;
  onStderr(chunk: Buffer): void;
  onClose(code: number | null, signal: NodeJS.Signals | null): void;
  onError(message: string): void;
}

/** OEM code page for the OS locale, used when shell output is not UTF-8. */
function oemEncoding(): string {
  const locale = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase();
  if (locale.startsWith("zh")) return "gbk";
  if (locale.startsWith("ja")) return "shift_jis";
  if (locale.startsWith("ko")) return "euc-kr";
  if (locale.startsWith("ru") || locale.startsWith("uk")) return "windows-1251";
  return "windows-1252";
}

/**
 * cmd.exe built-ins (dir, type, …) write in the OEM code page when there is
 * no console to switch (`windowsHide` spawns without one, so `chcp` cannot
 * help). Programs such as node/curl write UTF-8. Decode as UTF-8 first and
 * fall back to the locale's OEM code page only when the bytes are not valid
 * UTF-8.
 */
export function decodeShellOutput(chunks: Buffer[]): string {
  if (chunks.length === 0) return "";
  const combined = Buffer.concat(chunks);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    return new TextDecoder(oemEncoding()).decode(combined);
  }
}

function spawnShell(command: string, cwd: string, handlers: ShellHandlers): ChildProcess {
  const child = spawn(command, {
    cwd,
    shell: true,
    windowsHide: true,
    env: { ...process.env, WORKSPACE_DIR: cwd },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => handlers.onStdout(chunk));
  child.stderr?.on("data", (chunk: Buffer) => handlers.onStderr(chunk));
  child.on("error", (error) => handlers.onError(messageOf(error)));
  child.on("close", (code, signal) => handlers.onClose(code, signal));
  return child;
}

function shellExitLine(code: number | null, signal: NodeJS.Signals | null): string {
  if (code === 0) return "退出码 0";
  return `退出码 ${code ?? signal ?? "unknown"}`;
}

function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  // Throws ToolError(WORKSPACE_MISSING) before spawn: otherwise Node would
  // report the missing cwd as `spawn /bin/sh ENOENT`.
  workspaceRoot(cwd);
  return new Promise((resolve) => {
    let settled = false;
    let stopReason: "timeout" | "aborted" | null = null;
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    // Raw bytes until the command exits: the encoding is only known then.
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutBudget = { bytes: 0 };
    const stderrBudget = { bytes: 0 };
    const append = (chunks: Buffer[], chunk: Buffer, budget: { bytes: number }): void => {
      if (budget.bytes >= MAX_SHELL_OUTPUT * 4) return;
      const accepted = chunk.subarray(0, MAX_SHELL_OUTPUT * 4 - budget.bytes);
      budget.bytes += accepted.byteLength;
      chunks.push(accepted);
    };

    const finish = (ok: boolean, content: string): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      signal.removeEventListener("abort", onAbort);
      resolve(textResult(ok, content));
    };

    let child: ChildProcess;
    try {
      child = spawnShell(command, cwd, {
        onStdout: (chunk) => {
          append(stdoutChunks, chunk, stdoutBudget);
        },
        onStderr: (chunk) => {
          append(stderrChunks, chunk, stderrBudget);
        },
        onError: (message) => finish(false, `执行 shell 失败：${message}`),
        onClose: (code, exitSignal) => {
          const stdout = decodeShellOutput(stdoutChunks);
          const stderr = decodeShellOutput(stderrChunks);
          const out = truncateOutput(stdout.trimEnd());
          const err = truncateOutput(stderr.trimEnd());
          const sections: string[] = [];
          if (stopReason === "timeout") sections.push(`命令超时（${timeoutMs} ms）`);
          else if (stopReason === "aborted") sections.push("命令已取消");
          else sections.push(shellExitLine(code, exitSignal));
          if (out.text) sections.push(out.text);
          if (err.text) sections.push(`[stderr]\n${err.text}`);
          if (!out.text && !err.text) sections.push("(无输出)");
          finish(stopReason === null && code === 0, sections.join("\n"));
        },
      });
    } catch (error) {
      finish(false, `启动 shell 失败：${messageOf(error)}`);
      return;
    }

    const onAbort = (): void => {
      stopReason = "aborted";
      killTree(child);
      graceTimer = setTimeout(() => finish(false, "命令已取消"), 2000);
    };

    timer = setTimeout(() => {
      stopReason = "timeout";
      killTree(child);
      graceTimer = setTimeout(
        () =>
          finish(
            false,
            `命令超时（${timeoutMs} ms）\n${
              stdoutChunks.length || stderrChunks.length
                ? truncateOutput((decodeShellOutput(stdoutChunks) + decodeShellOutput(stderrChunks)).trim()).text
                : "(无输出)"
            }`,
          ),
        2000,
      );
    }, timeoutMs);

    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Drops long-finished records and kills records past their TTL. */
function pruneBackgroundProcesses(): void {
  const now = Date.now();
  for (const [id, record] of backgroundProcesses) {
    if (record.finishedAt !== null && now - record.finishedAt > FINISHED_PROCESS_RETENTION_MS) {
      backgroundProcesses.delete(id);
    } else if (record.finishedAt === null && now - record.startedAt > BACKGROUND_TTL_MS) {
      killTree(record.child);
      backgroundProcesses.delete(id);
    }
  }
}

function startBackgroundProcess(command: string, ctx: ToolContext): ToolExecutionResult {
  workspaceRoot(ctx.workspacePath);
  pruneBackgroundProcesses();
  const mine = [...backgroundProcesses.values()].filter(
    (record) => record.threadId === ctx.threadId,
  ).length;
  if (mine >= MAX_BACKGROUND_PROCESSES) {
    return textResult(
      false,
      `后台进程过多（每个会话最多 ${MAX_BACKGROUND_PROCESSES} 个）。先用 kill_process 结束不再需要的进程。`,
    );
  }
  const record: ShellProcess = {
    id: randomUUID().slice(0, 8),
    threadId: ctx.threadId,
    runId: ctx.runId,
    command,
    cwd: ctx.workspacePath,
    child: null as unknown as ChildProcess,
    stdout: "",
    stderr: "",
    truncated: false,
    readOut: 0,
    readErr: 0,
    exitCode: null,
    exitSignal: null,
    spawnError: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  try {
    // Long-running servers emit UTF-8; a streaming decoder keeps multi-byte
    // characters intact across chunk boundaries.
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    record.child = spawnShell(command, ctx.workspacePath, {
      onStdout: (chunk) => appendBounded(record, "stdout", stdoutDecoder.write(chunk)),
      onStderr: (chunk) => appendBounded(record, "stderr", stderrDecoder.write(chunk)),
      onError: (message) => {
        record.spawnError = message;
      },
      onClose: (code, signal) => {
        record.exitCode = code;
        record.exitSignal = signal;
        record.finishedAt = Date.now();
      },
    });
  } catch (error) {
    return textResult(false, `启动后台进程失败：${messageOf(error)}`);
  }
  backgroundProcesses.set(record.id, record);
  return textResult(
    true,
    `后台进程已启动：processId=${record.id}（pid=${record.child.pid ?? "?"}）。用 read_process 读取新输出 / 等待结束，用 kill_process 终止。`,
  );
}

function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function readProcessOutput(
  id: string,
  waitMs: number,
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  const record = backgroundProcesses.get(id);
  if (!record) {
    return textResult(false, `后台进程不存在：${id}（可能已被清理；每个会话的后台进程列表不会跨进程保留）`);
  }
  const deadline = Date.now() + waitMs;
  while (record.finishedAt === null && Date.now() < deadline) {
    if (!(await sleepUnlessAborted(200, signal))) break;
  }
  const out = record.stdout.slice(record.readOut);
  const err = record.stderr.slice(record.readErr);
  record.readOut = record.stdout.length;
  record.readErr = record.stderr.length;
  const elapsed = Math.round(((record.finishedAt ?? Date.now()) - record.startedAt) / 1000);
  const sections: string[] = [];
  if (record.spawnError) sections.push(`启动失败：${record.spawnError}`);
  else if (record.finishedAt === null) sections.push(`状态：运行中（已运行 ${elapsed}s）`);
  else sections.push(`状态：已结束（${shellExitLine(record.exitCode, record.exitSignal)}，耗时 ${elapsed}s）`);
  if (record.truncated) sections.push("[输出缓冲已满，更早的输出被丢弃]");
  sections.push(out ? `[stdout]\n${truncateOutput(out).text}` : "[stdout] (没有新输出)");
  if (err) sections.push(`[stderr]\n${truncateOutput(err).text}`);
  return textResult(record.finishedAt === null || record.exitCode === 0, sections.join("\n"));
}

function killBackgroundProcess(id: string): ToolExecutionResult {
  const record = backgroundProcesses.get(id);
  if (!record) return textResult(false, `后台进程不存在：${id}`);
  backgroundProcesses.delete(id);
  if (record.finishedAt !== null) {
    return textResult(true, `进程 ${id} 已结束（${shellExitLine(record.exitCode, record.exitSignal)}），记录已清理。`);
  }
  killTree(record.child);
  return textResult(true, `进程 ${id} 已终止。`);
}

const runShell: ToolDefinition = {
  name: "run_shell",
  timeoutMs: MAX_SHELL_TIMEOUT_MS + 5_000,
  description:
    "在当前工作区目录下执行一条 shell 命令，返回退出码、stdout 与 stderr。Windows 上由 cmd.exe 执行；默认超时 30 秒，最长 120 秒。安装依赖、启动开发服务器等长时间命令请用 background=true 后台运行，再用 read_process 读取输出。",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "要执行的命令，例如 dir 或 git status" },
      timeout_ms: {
        type: "integer",
        minimum: 1000,
        maximum: MAX_SHELL_TIMEOUT_MS,
        description: "超时毫秒数，默认 30000",
      },
      background: {
        type: "boolean",
        description: "true 时后台运行并立即返回 processId；用 read_process / kill_process 管理",
      },
    },
    required: ["command"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const command = typeof args.command === "string" ? args.command.trim() : "";
    if (!command) return textResult(false, "command 不能为空");
    if (args.background === true) return startBackgroundProcess(command, ctx);
    const timeoutMs = clampInteger(args.timeout_ms, SHELL_TIMEOUT_MS, 1000, MAX_SHELL_TIMEOUT_MS);
    return runShellCommand(command, ctx.workspacePath, timeoutMs, ctx.signal);
  },
};

const readProcess: ToolDefinition = {
  name: "read_process",
  timeoutMs: MAX_PROCESS_WAIT_MS + 5_000,
  description:
    "读取后台进程（run_shell background=true）自上次读取以来的新输出与状态。wait_ms 可等待进程结束或新输出，适合轮询安装/构建进度。",
  parameters: {
    type: "object",
    properties: {
      processId: { type: "string", description: "run_shell 返回的 processId" },
      wait_ms: {
        type: "integer",
        minimum: 0,
        maximum: MAX_PROCESS_WAIT_MS,
        description: "最多等待多少毫秒让进程结束；默认 0（立即返回当前输出）",
      },
    },
    required: ["processId"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const id = typeof args.processId === "string" ? args.processId.trim() : "";
    if (!id) return textResult(false, "processId 不能为空");
    const waitMs = clampInteger(args.wait_ms, 0, 0, MAX_PROCESS_WAIT_MS);
    return readProcessOutput(id, waitMs, ctx.signal);
  },
};

const killProcess: ToolDefinition = {
  name: "kill_process",
  timeoutMs: 10_000,
  description: "终止后台进程（及其子进程），并清理记录。已完成则只清理记录。",
  parameters: {
    type: "object",
    properties: { processId: { type: "string", description: "run_shell 返回的 processId" } },
    required: ["processId"],
    additionalProperties: false,
  },
  async execute(args) {
    const id = typeof args.processId === "string" ? args.processId.trim() : "";
    if (!id) return textResult(false, "processId 不能为空");
    return killBackgroundProcess(id);
  },
};

/* ------------------------------------------------------------------ */

/** File / shell tools executed on a device (engine host or Runner). */
export function buildBuiltinTools(): ToolDefinition[] {
  return [
    readFile,
    writeFile,
    editFile,
    applyPatch,
    searchFiles,
    glob,
    grep,
    runShell,
    readProcess,
    killProcess,
  ];
}

/** Exposed for unit tests. */
export const toolHelpers = { resolveInsideWorkspace, decodeShellOutput };

/** Tools whose execution happens on a device and therefore accept `device`. */
export const DEVICE_TOOL_NAMES: ReadonlySet<string> = new Set(
  buildBuiltinTools().map((tool) => tool.name),
);
