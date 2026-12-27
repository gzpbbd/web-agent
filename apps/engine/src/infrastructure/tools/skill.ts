import { promises as fs } from "node:fs";
import { discoverSkills } from "../../application/workspace-context.ts";
import type { ToolDefinition } from "../../domain/tools.ts";

const MAX_SKILL_CONTENT_CHARS = 24_000;

export interface SkillToolOptions {
  homeDir?: string;
}

/**
 * `skill`: loads one SKILL.md by name (the catalog in the per-run context only
 * carries name + one-line description). Skills are discovered live from the
 * same roots the worker reads: <workspace>/.agents|.claude|.codex|.dsh/skills
 * then ~/.agents|.claude|.codex|.dsh/skills.
 */
export function buildSkillTool(options: SkillToolOptions = {}): ToolDefinition {
  return {
    name: "skill",
    readOnly: true,
    timeoutMs: 10_000,
    description:
      "加载某个技能（SKILL.md）的完整说明。任务匹配「可用技能」里的某一项时，先用本工具按 name 读取全文，再按说明执行。",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "技能名称（见上下文里的可用技能列表）" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    async execute(args, ctx) {
      const wanted = typeof args.name === "string" ? args.name.trim() : "";
      if (!wanted) {
        return {
          ok: false,
          content: "name 不能为空",
          error: { code: "INVALID_ARGS", message: "name 不能为空" },
        };
      }
      const skills = await discoverSkills(ctx.workspacePath, { homeDir: options.homeDir }).catch(
        () => [],
      );
      const found = skills.find((skill) => skill.name.toLowerCase() === wanted.toLowerCase());
      if (!found) {
        const available = skills.map((skill) => skill.name).join("、") || "无";
        return {
          ok: false,
          content: `没有找到技能「${wanted}」。可用技能：${available}`,
          error: { code: "SKILL_NOT_FOUND", message: `没有找到技能「${wanted}」` },
        };
      }
      let text: string;
      try {
        text = await fs.readFile(found.file, "utf8");
      } catch (error) {
        return {
          ok: false,
          content: `读取技能文件失败：${error instanceof Error ? error.message : String(error)}`,
          error: { code: "SKILL_READ_FAILED", message: "读取技能文件失败" },
        };
      }
      const body =
        text.length > MAX_SKILL_CONTENT_CHARS
          ? `${text.slice(0, MAX_SKILL_CONTENT_CHARS)}\n…（技能文件过长，已截断）`
          : text;
      return {
        ok: true,
        content:
          `技能：${found.name}（来源 ${found.source}）\n` +
          `技能目录：${found.dir}（同目录下的附件/脚本可让用户在设备上查看，或把内容复制到工作区后 read_file）\n\n` +
          body,
      };
    },
  };
}