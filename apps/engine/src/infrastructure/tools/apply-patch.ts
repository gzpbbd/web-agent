import { promises as fs } from "node:fs";
import path from "node:path";
import type { ToolDefinition, ToolExecutionResult } from "../../domain/tools.ts";
import { ToolError } from "../../domain/tools.ts";
import { resolveInsideWorkspace } from "./builtin.ts";

interface Hunk {
  oldLines: string[];
  newLines: string[];
}

type PatchOperation =
  | { kind: "update"; path: string; hunks: Hunk[] }
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string };

function parsePatch(patch: string): PatchOperation[] {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  const begin = lines.findIndex((line) => line.trim() === "*** Begin Patch");
  const end = lines.findIndex((line) => line.trim() === "*** End Patch");
  if (begin < 0 || end < 0 || end <= begin) {
    throw new ToolError("INVALID_PATCH", "补丁必须以 *** Begin Patch 开始、*** End Patch 结束");
  }

  const operations: PatchOperation[] = [];
  let current: PatchOperation | null = null;
  for (let index = begin + 1; index < end; index += 1) {
    const line = lines[index]!;
    if (line.startsWith("*** Update File: ")) {
      current = { kind: "update", path: line.slice("*** Update File: ".length).trim(), hunks: [] };
      operations.push(current);
      continue;
    }
    if (line.startsWith("*** Add File: ")) {
      current = {
        kind: "add",
        path: line.slice("*** Add File: ".length).trim(),
        content: "",
      };
      operations.push(current);
      continue;
    }
    if (line.startsWith("*** Delete File: ")) {
      current = {
        kind: "delete",
        path: line.slice("*** Delete File: ".length).trim(),
      };
      operations.push(current);
      continue;
    }
    if (line.startsWith("*** ")) {
      throw new ToolError("INVALID_PATCH", `无法识别的补丁指令：${line}`);
    }
    if (!current) {
      if (line.trim() === "") continue;
      throw new ToolError("INVALID_PATCH", `补丁指令之前出现了内容：${line}`);
    }
    if (current.kind === "add") {
      if (line.startsWith("+")) current.content += `${line.slice(1)}\n`;
      else if (line === "") current.content += "\n";
      else throw new ToolError("INVALID_PATCH", "新增文件的行必须以 + 开头");
      continue;
    }
    if (current.kind === "delete") {
      if (line.trim() === "") continue;
      throw new ToolError("INVALID_PATCH", "删除文件的段落不应包含内容");
    }
    if (current.kind !== "update") continue;

    if (line.startsWith("@@")) {
      current.hunks.push({ oldLines: [], newLines: [] });
      continue;
    }
    if (current.hunks.length === 0) {
      current.hunks.push({ oldLines: [], newLines: [] });
    }
    const hunk = current.hunks[current.hunks.length - 1]!;
    if (line.startsWith("+")) hunk.newLines.push(line.slice(1));
    else if (line.startsWith("-")) hunk.oldLines.push(line.slice(1));
    else if (line.startsWith("\\")) {
      // "\ No newline at end of file" marker: nothing to do.
    } else if (line.startsWith(" ")) {
      hunk.oldLines.push(line.slice(1));
      hunk.newLines.push(line.slice(1));
    } else if (line === "") {
      hunk.oldLines.push("");
      hunk.newLines.push("");
    } else {
      throw new ToolError("INVALID_PATCH", `更新段落中的行必须以空格、+ 或 - 开头：${line}`);
    }
  }
  return operations;
}

function findSequence(haystack: string[], needle: string[], from: number): number {
  if (needle.length === 0) return Math.min(from, haystack.length);
  outer: for (let start = from; start <= haystack.length - needle.length; start += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) continue outer;
    }
    return start;
  }
  return -1;
}

function applyHunks(content: string, hunks: Hunk[], filePath: string): string {
  const lines = content.split("\n");
  let cursor = 0;
  for (const [index, hunk] of hunks.entries()) {
    const at = findSequence(lines, hunk.oldLines, cursor);
    if (at < 0) {
      throw new ToolError(
        "PATCH_CONTEXT_NOT_FOUND",
        `${filePath} 第 ${index + 1} 个 hunk 的上下文未找到；请重新读取文件后再生成补丁`,
      );
    }
    lines.splice(at, hunk.oldLines.length, ...hunk.newLines);
    cursor = at + hunk.newLines.length;
  }
  return lines.join("\n");
}

/**
 * Codex-style patch tool:
 *
 *   *** Begin Patch
 *   *** Update File: path
 *   @@ optional context
 *    context line
 *   -removed
 *   +added
 *   *** Add File: path
 *   +content
 *   *** Delete File: path
 *   *** End Patch
 *
 * All operations are validated before anything is written.
 */
export const applyPatch: ToolDefinition = {
  name: "apply_patch",
  timeoutMs: 30_000,
  description:
    "用 Codex 风格补丁修改工作区文件。支持 Update File（上下文 + 增删行）、Add File、Delete File；所有路径相对工作区。适合多文件、多段精确修改；简单单处替换可用 edit_file。",
  parameters: {
    type: "object",
    properties: {
      patch: {
        type: "string",
        description:
          "*** Begin Patch 开头、*** End Patch 结尾的补丁文本；Update 段用空格表示上下文、- 删除、+ 新增",
      },
    },
    required: ["patch"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const patch = typeof args.patch === "string" ? args.patch : "";
    if (!patch.trim()) {
      return { ok: false, content: "patch 不能为空", error: { code: "INVALID_ARGS", message: "patch 不能为空" } };
    }
    try {
      const operations = parsePatch(patch);
      const updates = new Map<string, string>();
      const adds = new Map<string, string>();
      const deletes = new Set<string>();

      // Phase 1: validate and compute every file before writing.
      for (const operation of operations) {
        const absolute = resolveInsideWorkspace(ctx.workspacePath, operation.path);
        if (operation.kind === "update") {
          if (!updates.has(absolute) && !adds.has(absolute)) {
            const current = await fs.readFile(absolute, "utf8").catch(() => null);
            if (current === null) {
              throw new ToolError("PATCH_FILE_NOT_FOUND", `文件不存在：${operation.path}`);
            }
            updates.set(absolute, current);
          }
          const base = updates.get(absolute) ?? adds.get(absolute) ?? "";
          updates.set(absolute, applyHunks(base, operation.hunks, operation.path));
        } else if (operation.kind === "add") {
          if (updates.has(absolute) || adds.has(absolute)) {
            throw new ToolError("PATCH_DUPLICATE", `补丁中重复出现文件：${operation.path}`);
          }
          if (deletes.has(absolute)) deletes.delete(absolute);
          adds.set(absolute, operation.content);
        } else {
          if (updates.has(absolute) || adds.has(absolute)) {
            throw new ToolError("PATCH_DUPLICATE", `同一补丁中既修改又删除：${operation.path}`);
          }
          deletes.add(absolute);
        }
      }

      // Phase 2: write.
      for (const [absolute, content] of updates) {
        await fs.writeFile(absolute, content, "utf8");
      }
      for (const [absolute, content] of adds) {
        await fs.mkdir(path.dirname(absolute), { recursive: true });
        await fs.writeFile(absolute, content, "utf8");
      }
      for (const absolute of deletes) {
        await fs.unlink(absolute);
      }

      const summary: string[] = [];
      if (updates.size) summary.push(`更新 ${updates.size} 个文件`);
      if (adds.size) summary.push(`新增 ${adds.size} 个文件`);
      if (deletes.size) summary.push(`删除 ${deletes.size} 个文件`);
      return {
        ok: true,
        content: `补丁应用成功：${summary.join("，") || "无文件变化"}`,
      };
    } catch (error) {
      if (error instanceof ToolError) throw error;
      return {
        ok: false,
        content: `补丁应用失败：${error instanceof Error ? error.message : String(error)}`,
        error: {
          code: "PATCH_FAILED",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  },
};
