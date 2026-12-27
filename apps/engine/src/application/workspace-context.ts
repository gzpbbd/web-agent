import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/** One project instruction file (AGENTS.md / CLAUDE.md …) to inject into the context. */
export interface InstructionFile {
  /** Path shown to the model: relative to the workspace when inside it. */
  label: string;
  content: string;
}

/** A SKILL.md discovered in one of the skill roots. */
export interface SkillSummary {
  name: string;
  description: string;
  /** Absolute path of the skill file (SKILL.md). */
  file: string;
  /** Absolute path of the skill directory (other files of the skill live here). */
  dir: string;
  /** Which root it came from, e.g. "workspace .agents/skills" or "user ~/.codex/skills". */
  source: string;
}

export interface WorkspaceContext {
  instructions: InstructionFile[];
  skills: SkillSummary[];
}

export interface WorkspaceContextOptions {
  /** Home directory used for the user-level roots (tests inject a temp dir). */
  homeDir?: string;
  /** Total character budget for all project instruction files. */
  maxInstructionChars?: number;
  /** Max skills listed in the catalog. */
  maxSkills?: number;
}

const DEFAULT_MAX_INSTRUCTION_CHARS = 24_000;
const DEFAULT_MAX_SKILLS = 60;
const MAX_SKILL_FILE_CHARS = 64_000;
const MAX_SKILL_DESCRIPTION_CHARS = 220;

/**
 * Same-directory instruction candidates, in precedence order. `AGENTS.override.md`
 * (Codex) wins over `AGENTS.md`; `CLAUDE.md` (Claude Code) and the `.local`
 * overlays (dsh) are accepted as aliases. Mirrors codex / dsh / claude-code so a
 * repository does not need web-agent specific files.
 */
const DIR_INSTRUCTION_BASE = ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"];
const DIR_INSTRUCTION_LOCAL = ["AGENTS.local.md", "CLAUDE.local.md"];
/** User-level instructions: shared agents home (dsh) + the three harness homes. */
const USER_INSTRUCTION_FILES = [
  path.join(".agents", "AGENTS.md"),
  path.join(".codex", "AGENTS.md"),
  path.join(".claude", "CLAUDE.md"),
  path.join(".dsh", "AGENTS.md"),
];

/** Project skill roots, relative to the workspace (same names dsh / claude-code / codex use). */
const PROJECT_SKILL_ROOTS = [
  { rel: path.join(".agents", "skills"), source: "workspace .agents/skills" },
  { rel: path.join(".claude", "skills"), source: "workspace .claude/skills" },
  { rel: path.join(".codex", "skills"), source: "workspace .codex/skills" },
  { rel: path.join(".dsh", "skills"), source: "workspace .dsh/skills" },
];
const USER_SKILL_ROOTS = [
  { rel: path.join(".agents", "skills"), source: "user ~/.agents/skills" },
  { rel: path.join(".claude", "skills"), source: "user ~/.claude/skills" },
  { rel: path.join(".codex", "skills"), source: "user ~/.codex/skills" },
  { rel: path.join(".dsh", "skills"), source: "user ~/.dsh/skills" },
];

async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

async function isDir(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/** Walks up from `start` to the nearest directory with `.git`; falls back to `start`. */
export async function findProjectRoot(start: string): Promise<string> {
  let current = path.resolve(start);
  for (;;) {
    try {
      await fs.stat(path.join(current, ".git"));
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(start);
      current = parent;
    }
  }
}

function displayPath(
  file: string,
  workspacePath: string,
  homeDir: string,
  projectRoot: string,
): string {
  // Files inside the project are shown relative to the workspace (e.g. ../../AGENTS.md).
  const fromWorkspace = path.relative(workspacePath, file);
  const insideProject =
    fromWorkspace === "" ||
    (!path.isAbsolute(fromWorkspace) &&
      !path.relative(projectRoot, file).startsWith(".."));
  if (insideProject && fromWorkspace) return fromWorkspace.split(path.sep).join("/");
  const fromHome = path.relative(homeDir, file);
  if (fromHome && !fromHome.startsWith("..") && !path.isAbsolute(fromHome)) {
    return `~/${fromHome.split(path.sep).join("/")}`;
  }
  return file;
}

async function readInstruction(
  file: string,
  workspacePath: string,
  homeDir: string,
  projectRoot: string,
): Promise<InstructionFile | null> {
  try {
    const text = (await fs.readFile(file, "utf8")).trim();
    if (!text) return null;
    return { label: displayPath(file, workspacePath, homeDir, projectRoot), content: text };
  } catch {
    return null;
  }
}

/**
 * Collects instruction files: user-global (shared `~/.agents/AGENTS.md` and the
 * codex / claude / dsh homes), then every directory from the project root down
 * to the workspace. In one directory `AGENTS.override.md` replaces `AGENTS.md`
 * (Codex semantics); `CLAUDE.md` and `.local` overlays are appended when they
 * differ. Duplicate contents and directories above the project root are skipped,
 * and the total is capped to keep the prompt small.
 */
export async function loadInstructions(
  workspacePath: string,
  options: WorkspaceContextOptions = {},
): Promise<InstructionFile[]> {
  const homeDir = options.homeDir ?? os.homedir();
  const budget = options.maxInstructionChars ?? DEFAULT_MAX_INSTRUCTION_CHARS;
  const result: InstructionFile[] = [];
  const seen = new Set<string>();
  let used = 0;
  const projectRoot = await findProjectRoot(workspacePath);

  const push = (entry: InstructionFile | null): void => {
    if (!entry || seen.has(entry.content)) return;
    const remaining = budget - used;
    if (remaining <= 0) return;
    let content = entry.content;
    if (content.length > remaining) {
      const marker = "\n…（已截断）";
      content =
        remaining <= marker.length
          ? marker.slice(0, remaining)
          : `${entry.content.slice(0, remaining - marker.length)}${marker}`;
      content = content.slice(0, remaining);
    }
    seen.add(entry.content);
    used += content.length;
    result.push({ label: entry.label, content });
  };

  // 1) user-level files.
  for (const rel of USER_INSTRUCTION_FILES) {
    push(await readInstruction(path.join(homeDir, rel), workspacePath, homeDir, projectRoot));
  }

  // 2) project files, from the project root down to the workspace.
  const chain: string[] = [];
  let cursor = path.resolve(workspacePath);
  for (;;) {
    chain.unshift(cursor);
    if (cursor === projectRoot) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (const dir of chain) {
    for (const name of DIR_INSTRUCTION_BASE) {
      const entry = await readInstruction(path.join(dir, name), workspacePath, homeDir, projectRoot);
      if (!entry) continue;
      push(entry);
      // First match wins in a directory: AGENTS.override.md > AGENTS.md > CLAUDE.md.
      break;
    }
    for (const name of DIR_INSTRUCTION_LOCAL) {
      push(await readInstruction(path.join(dir, name), workspacePath, homeDir, projectRoot));
    }
  }
  return result;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Minimal YAML frontmatter reader for SKILL.md (name / description only).
 * Handles `key: value` lines and `|` / `>` block scalars used by real skills.
 */
export function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
  const match = FRONTMATTER.exec(text);
  if (!match) return {};
  const lines = match[1]!.split(/\r?\n/);
  const fields: Record<string, string> = {};
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!pair) continue;
    const key = pair[1]!.toLowerCase();
    const raw = pair[2]!.trim();
    if (raw === "|" || raw === ">" || raw === "|-" || raw === ">-") {
      const block: string[] = [];
      while (index + 1 < lines.length && /^\s+/.test(lines[index + 1]!)) {
        index += 1;
        block.push(lines[index]!.trim());
      }
      fields[key] = raw.startsWith("|") ? block.join("\n") : block.join(" ");
    } else {
      fields[key] = unquote(raw);
    }
  }
  return { name: fields.name, description: fields.description };
}

function fallbackDescription(text: string): string {
  const body = text.replace(FRONTMATTER, "");
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("```")) continue;
    return trimmed;
  }
  return "";
}

function clip(value: string, max: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

/**
 * Discovers SKILL.md files under the shared roots used by dsh (`.agents/skills`),
 * Claude Code (`.claude/skills`) and Codex (`.codex/skills`), project first then
 * user-level. The first skill of a given name wins.
 */
export async function discoverSkills(
  workspacePath: string,
  options: WorkspaceContextOptions = {},
): Promise<SkillSummary[]> {
  const homeDir = options.homeDir ?? os.homedir();
  const maxSkills = options.maxSkills ?? DEFAULT_MAX_SKILLS;
  const roots: Array<{ dir: string; source: string }> = [
    ...PROJECT_SKILL_ROOTS.map((root) => ({ dir: path.join(workspacePath, root.rel), source: root.source })),
    ...USER_SKILL_ROOTS.map((root) => ({ dir: path.join(homeDir, root.rel), source: root.source })),
  ];
  const skills: SkillSummary[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    if (!(await isDir(root.dir))) continue;
    let entries: string[];
    try {
      entries = (await fs.readdir(root.dir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch {
      continue;
    }
    for (const name of entries) {
      if (skills.length >= maxSkills) return skills;
      const dir = path.join(root.dir, name);
      const file = path.join(dir, "SKILL.md");
      if (!(await isFile(file))) continue;
      let text: string;
      try {
        text = await fs.readFile(file, "utf8");
      } catch {
        continue;
      }
      if (text.length > MAX_SKILL_FILE_CHARS) text = text.slice(0, MAX_SKILL_FILE_CHARS);
      const meta = parseSkillFrontmatter(text);
      const skillName = (meta.name ?? name).trim() || name;
      const key = skillName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const description = clip(meta.description ?? fallbackDescription(text), MAX_SKILL_DESCRIPTION_CHARS);
      skills.push({ name: skillName, description, file, dir, source: root.source });
    }
  }
  return skills;
}

/** Instructions + skills for one workspace (what the worker injects into every run). */
export async function loadWorkspaceContext(
  workspacePath: string,
  options: WorkspaceContextOptions = {},
): Promise<WorkspaceContext> {
  const [instructions, skills] = await Promise.all([
    loadInstructions(workspacePath, options).catch(() => []),
    discoverSkills(workspacePath, options).catch(() => []),
  ]);
  return { instructions, skills };
}
