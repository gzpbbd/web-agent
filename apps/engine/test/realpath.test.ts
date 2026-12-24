import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildBuiltinTools } from "../src/infrastructure/tools/builtin.ts";
import { ToolRegistry } from "../src/domain/tools.ts";

test("file tools reject a symlink that escapes the workspace", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "web-agent-realpath-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "web-agent-outside-"));
  await fs.writeFile(path.join(outside, "secret.txt"), "secret", "utf8");
  const link = path.join(workspace, "escape");
  await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir");

  try {
    const registry = new ToolRegistry(buildBuiltinTools());
    const result = await registry.execute(
      "read_file",
      { path: "escape/secret.txt" },
      {
        runId: "r",
        threadId: "t",
        workspaceId: "ws",
        workspacePath: workspace,
        signal: new AbortController().signal,
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "PATH_OUTSIDE_WORKSPACE");
  } finally {
    await fs.unlink(link).catch(() => undefined);
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});
