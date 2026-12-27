import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import {
  discoverSkills,
  loadInstructions,
  parseSkillFrontmatter,
} from "../src/application/workspace-context.ts";
import { buildSkillTool } from "../src/infrastructure/tools/skill.ts";
import type { ToolContext } from "../src/domain/tools.ts";

let root = "";
let home = "";
let workspace = "";

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "web-agent-wsctx-"));
  home = path.join(root, "home");
  const project = path.join(root, "project");
  workspace = path.join(project, "apps", "demo");
  await fs.mkdir(path.join(project, ".git"), { recursive: true });
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(home, { recursive: true });

  // project instructions
  await fs.writeFile(path.join(project, "AGENTS.md"), "# root agents\nroot rule\n", "utf8");
  await fs.writeFile(path.join(project, "apps", "AGENTS.md"), "apps rule\n", "utf8");
  await fs.writeFile(path.join(project, "apps", "AGENTS.override.md"), "apps override wins\n", "utf8");
  await fs.writeFile(path.join(workspace, "CLAUDE.md"), "workspace claude rule\n", "utf8");
  await fs.writeFile(path.join(workspace, "AGENTS.local.md"), "workspace local rule\n", "utf8");
  // user-level instructions
  await fs.mkdir(path.join(home, ".agents"), { recursive: true });
  await fs.mkdir(path.join(home, ".codex"), { recursive: true });
  await fs.writeFile(path.join(home, ".agents", "AGENTS.md"), "user agents rule\n", "utf8");
  await fs.writeFile(path.join(home, ".codex", "AGENTS.md"), "user codex rule\n", "utf8");

  // skills: project (claude + agents) and user (codex)
  await fs.mkdir(path.join(workspace, ".claude", "skills", "deploy"), { recursive: true });
  await fs.writeFile(
    path.join(workspace, ".claude", "skills", "deploy", "SKILL.md"),
    "---\nname: deploy\ndescription: >\n  Deploy the app to prod\n  carefully\n---\n\n# Deploy\nsteps\n",
    "utf8",
  );
  await fs.mkdir(path.join(workspace, ".agents", "skills", "plain-skill"), { recursive: true });
  await fs.writeFile(
    path.join(workspace, ".agents", "skills", "plain-skill", "SKILL.md"),
    "# Plain skill\n\nNo frontmatter here.\n",
    "utf8",
  );
  await fs.mkdir(path.join(home, ".codex", "skills", "deploy"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".codex", "skills", "deploy", "SKILL.md"),
    "---\nname: deploy\ndescription: user level duplicate\n---\nuser body\n",
    "utf8",
  );
  await fs.mkdir(path.join(home, ".codex", "skills", "review"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".codex", "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: \"Review code for bugs\"\n---\nreview body\n",
    "utf8",
  );
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
});

test("instructions: user-level first, then project root → workspace, override beats AGENTS.md", async () => {
  const files = await loadInstructions(workspace, { homeDir: home });
  const labels = files.map((file) => file.label);
  assert.deepEqual(labels, [
    "~/.agents/AGENTS.md",
    "~/.codex/AGENTS.md",
    "../../AGENTS.md",
    "../AGENTS.override.md",
    "CLAUDE.md",
    "AGENTS.local.md",
  ]);
  assert.equal(files.find((file) => file.label === "../AGENTS.override.md")!.content, "apps override wins");
  // the overridden apps/AGENTS.md is not included
  assert.ok(!files.some((file) => file.content.includes("apps rule")));
});

test("instructions stop at the project root (.git) and respect the budget", async () => {
  // A file above the project root must not be read.
  await fs.writeFile(path.join(root, "AGENTS.md"), "above project root\n", "utf8");
  const files = await loadInstructions(workspace, { homeDir: home });
  assert.ok(!files.some((file) => file.content.includes("above project root")));

  const small = await loadInstructions(workspace, { homeDir: home, maxInstructionChars: 40 });
  const total = small.reduce((sum, file) => sum + file.content.length, 0);
  assert.ok(total <= 40, `total ${total} should fit the budget`);
  assert.ok(small.some((file) => file.content.includes("已截断")));
});

test("skills: project roots beat user roots, frontmatter + fallback description", async () => {
  const skills = await discoverSkills(workspace, { homeDir: home });
  const names = skills.map((skill) => skill.name);
  assert.deepEqual(names, ["plain-skill", "deploy", "review"]);
  const deploy = skills.find((skill) => skill.name === "deploy")!;
  assert.equal(deploy.source, "workspace .claude/skills");
  assert.equal(deploy.description, "Deploy the app to prod carefully");
  const plain = skills.find((skill) => skill.name === "plain-skill")!;
  assert.equal(plain.description, "No frontmatter here.");
  const review = skills.find((skill) => skill.name === "review")!;
  assert.equal(review.source, "user ~/.codex/skills");
  assert.equal(review.description, "Review code for bugs");
});

test("frontmatter parser handles simple, quoted and block values", () => {
  assert.deepEqual(parseSkillFrontmatter("---\nname: a\ndescription: \"b: c\"\n---\nbody"), {
    name: "a",
    description: "b: c",
  });
  assert.deepEqual(parseSkillFrontmatter("---\nname: x\ndescription: |\n  line1\n  line2\n---\n"), {
    name: "x",
    description: "line1\nline2",
  });
  assert.deepEqual(parseSkillFrontmatter("no frontmatter"), {});
});

test("skill tool returns the full SKILL.md and lists names when unknown", async () => {
  const tool = buildSkillTool({ homeDir: home });
  const ctx: ToolContext = {
    runId: "r",
    threadId: "t",
    workspaceId: "ws",
    workspacePath: workspace,
    signal: new AbortController().signal,
  };
  const ok = await tool.execute({ name: "review" }, ctx);
  assert.equal(ok.ok, true);
  assert.match(ok.content, /review body/);
  assert.match(ok.content, /技能目录/);
  const missing = await tool.execute({ name: "nope" }, ctx);
  assert.equal(missing.ok, false);
  assert.equal(missing.error?.code, "SKILL_NOT_FOUND");
  assert.match(missing.content, /deploy/);
});
