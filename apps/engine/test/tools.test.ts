import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { ToolRegistry, type ToolContext } from "../src/domain/tools.ts";
import { buildBuiltinTools } from "../src/infrastructure/tools/builtin.ts";

let workspace = "";
const tools = new Map(buildBuiltinTools().map((tool) => [tool.name, tool]));
const registry = new ToolRegistry(buildBuiltinTools());

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: "run_test",
    threadId: "thread_test",
    workspaceId: "ws_test",
    workspacePath: workspace,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function execute(name: string, args: Record<string, unknown>, ctx = context()) {
  const tool = tools.get(name);
  assert.ok(tool, `tool ${name} should exist`);
  return registry.execute(name, args, ctx);
}

before(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "webagent-tools-"));
});

after(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

test("exposes the built-in workspace tools", () => {
  assert.deepEqual([...tools.keys()].sort(), [
    "apply_patch",
    "edit_file",
    "glob",
    "grep",
    "kill_process",
    "read_file",
    "read_process",
    "run_shell",
    "search_files",
    "write_file",
  ]);
});

test("write_file creates parents, read_file returns numbered content, append works", async () => {
  const written = await execute("write_file", {
    path: "src/hello.txt",
    content: "第一行\n第二行\n",
  });
  assert.equal(written.ok, true);
  const absolute = path.join(workspace, "src", "hello.txt");
  assert.equal(await fs.readFile(absolute, "utf8"), "第一行\n第二行\n");

  const read = await execute("read_file", { path: "src/hello.txt" });
  assert.equal(read.ok, true);
  assert.match(read.content, /1 \| 第一行/);
  assert.match(read.content, /2 \| 第二行/);

  await execute("write_file", { path: "src/hello.txt", content: "第三行", append: true });
  assert.equal(await fs.readFile(absolute, "utf8"), "第一行\n第二行\n第三行");

  const range = await execute("read_file", { path: "src/hello.txt", start_line: 2, limit: 1 });
  assert.match(range.content, /2 \| 第二行/);
  assert.doesNotMatch(range.content, /第三行/);
});

test("file tools refuse paths outside the workspace", async () => {
  const outside = path.join(os.tmpdir(), `webagent-outside-${Date.now()}.txt`);
  const write = await execute("write_file", { path: `../${path.basename(outside)}`, content: "nope" });
  assert.equal(write.ok, false);
  assert.match(write.content, /工作区/);
  await assert.rejects(fs.stat(outside));

  const read = await execute("read_file", { path: "../outside.txt" });
  assert.equal(read.ok, false);
});

test("search_files finds file names and matching content lines", async () => {
  await execute("write_file", {
    path: "docs/agent-notes.md",
    content: "# Notes\n\nThe Agent Loop calls tools.\nagent harness is here.\n",
  });
  await execute("write_file", { path: "docs/other.md", content: "nothing relevant" });

  const result = await execute("search_files", { query: "agent" });
  assert.equal(result.ok, true);
  assert.match(result.content, /agent-notes\.md\s+\[文件名匹配\]/);
  assert.match(result.content, /docs\/agent-notes\.md:3:/);
  assert.match(result.content, /docs\/agent-notes\.md:4:/);
  assert.doesNotMatch(result.content, /other\.md/);

  const subdir = await execute("search_files", { query: "agent", path: "docs" });
  assert.equal(subdir.ok, true);
  assert.match(subdir.content, /agent-notes\.md/);
  const missing = await execute("search_files", { query: "no-such-token-xyz" });
  assert.match(missing.content, /没有找到/);
});

test("run_shell executes in the workspace and reports exit codes", async () => {
  const pwd = await execute("run_shell", {
    command: process.platform === "win32" ? "cd" : "pwd",
  });
  assert.equal(pwd.ok, true);
  assert.match(pwd.content, /退出码 0/);
  assert.ok(
    pwd.content.toLowerCase().includes(workspace.toLowerCase()),
    `expected cwd ${workspace} in output: ${pwd.content}`,
  );

  const created = await execute("run_shell", {
    command: `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync('from-shell.txt','ok')"`,
  });
  assert.equal(created.ok, true, created.content);
  assert.equal(await fs.readFile(path.join(workspace, "from-shell.txt"), "utf8"), "ok");

  const failed = await execute("run_shell", {
    command: `${JSON.stringify(process.execPath)} -e "process.exit(3)"`,
  });
  assert.equal(failed.ok, false);
  assert.match(failed.content, /退出码 3/);
});

test("run_shell times out a long-running command", async () => {
  const started = Date.now();
  const result = await execute(
    "run_shell",
    {
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 60000)"`,
      timeout_ms: 1000,
    },
    context(),
  );
  assert.equal(result.ok, false);
  assert.match(result.content, /超时/);
  assert.ok(Date.now() - started < 10_000);
});

test("every tool reports a missing workspace directory instead of a raw ENOENT", async () => {
  // Simulate a workspace whose directory disappeared (e.g. a reboot wiping /tmp).
  const gone = path.join(workspace, "gone-workspace");
  await fs.mkdir(gone);
  await fs.writeFile(path.join(gone, "hello.txt"), "x");
  await fs.rm(gone, { recursive: true });
  const ctx = context({ workspacePath: gone });

  const cases: Array<[string, Record<string, unknown>]> = [
    ["run_shell", { command: "ls" }],
    ["read_file", { path: "hello.txt" }],
    ["write_file", { path: "hello.txt", content: "y" }],
    ["search_files", { query: "hello" }],
  ];
  for (const [name, args] of cases) {
    const result = await execute(name, args, ctx);
    assert.equal(result.ok, false, `${name} should fail`);
    assert.match(result.content, /工作区目录不存在/, `${name}: ${result.content}`);
    assert.doesNotMatch(result.content, /spawn|ENOENT/, `${name} must not leak raw errors: ${result.content}`);
    assert.equal(result.error?.code, "WORKSPACE_MISSING", `${name} error code`);
  }
});

test("write_file reports paths relative to the real workspace when the workspace is a symlink", async () => {
  const link = path.join(os.tmpdir(), `webagent-link-${Date.now()}`);
  try {
    await fs.symlink(workspace, link, "dir");
  } catch {
    return; // creating symlinks needs extra privileges on some Windows setups
  }
  try {
    const result = await execute("write_file", { path: "linked.txt", content: "x" }, context({ workspacePath: link }));
    assert.equal(result.ok, true, result.content);
    assert.match(result.content, /^已写入 linked\.txt/, `unexpected path in: ${result.content}`);
    assert.doesNotMatch(result.content, /\.\./, result.content);
  } finally {
    await fs.rm(link, { force: true });
  }
});
