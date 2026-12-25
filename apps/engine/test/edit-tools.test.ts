import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { ToolRegistry, type ToolContext } from "../src/domain/tools.ts";
import { buildBuiltinTools } from "../src/infrastructure/tools/builtin.ts";

let workspace = "";
const registry = new ToolRegistry(buildBuiltinTools());

function context(): ToolContext {
  return {
    runId: "r",
    threadId: "t",
    workspaceId: "ws",
    workspacePath: workspace,
    signal: new AbortController().signal,
  };
}

before(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "web-agent-edit-"));
  await fs.mkdir(path.join(workspace, "src"), { recursive: true });
  await fs.writeFile(path.join(workspace, "src", "app.ts"), "const a = 1;\nconst b = 2;\n", "utf8");
  await fs.writeFile(path.join(workspace, "src", "old.txt"), "old", "utf8");
});

after(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

test("edit_file replaces a unique string", async () => {
  const result = await registry.execute(
    "edit_file",
    { path: "src/app.ts", old_string: "const a = 1;", new_string: "const a = 3;" },
    context(),
  );
  assert.equal(result.ok, true);
  assert.match(result.content, /替换 1 处/);
  assert.equal(await fs.readFile(path.join(workspace, "src", "app.ts"), "utf8"), "const a = 3;\nconst b = 2;\n");
});

test("edit_file rejects ambiguous replacements", async () => {
  const result = await registry.execute(
    "edit_file",
    { path: "src/app.ts", old_string: "const", new_string: "let" },
    context(),
  );
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "EDIT_AMBIGUOUS");
});

test("edit_file reports a missing old_string", async () => {
  const result = await registry.execute(
    "edit_file",
    { path: "src/app.ts", old_string: "not-there", new_string: "x" },
    context(),
  );
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "EDIT_NOT_FOUND");
});

test("apply_patch updates, adds and deletes files", async () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/app.ts",
    "@@",
    "-const a = 3;",
    "+const a = 4;",
    "*** Add File: src/new.txt",
    "+hello",
    "*** Delete File: src/old.txt",
    "*** End Patch",
  ].join("\n");
  const result = await registry.execute("apply_patch", { patch }, context());
  assert.equal(result.ok, true, result.content);
  assert.equal(await fs.readFile(path.join(workspace, "src", "app.ts"), "utf8"), "const a = 4;\nconst b = 2;\n");
  assert.equal(await fs.readFile(path.join(workspace, "src", "new.txt"), "utf8"), "hello\n");
  await assert.rejects(fs.stat(path.join(workspace, "src", "old.txt")));
});

test("glob finds files by pattern", async () => {
  const result = await registry.execute("glob", { pattern: "**/*.ts" }, context());
  assert.equal(result.ok, true);
  assert.match(result.content, /src\/app\.ts/);
});

test("grep finds matching lines", async () => {
  const result = await registry.execute("grep", { pattern: "const a" }, context());
  assert.equal(result.ok, true);
  assert.match(result.content, /src\/app\.ts:1:/);
});
