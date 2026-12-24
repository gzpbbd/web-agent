import assert from "node:assert/strict";
import { test } from "node:test";
import { ToolRegistry, type ToolDefinition } from "../src/domain/tools.ts";

const ctx = {
  runId: "r",
  threadId: "t",
  workspaceId: "ws",
  workspacePath: process.cwd(),
  signal: new AbortController().signal,
};

test("registry aborts a tool that ignores the abort signal", async () => {
  const hang: ToolDefinition = {
    name: "hang",
    description: "test tool that never resolves",
    timeoutMs: 20,
    parameters: { type: "object", properties: {} },
    execute: () => new Promise(() => undefined),
  };
  const registry = new ToolRegistry([hang]);
  const result = await registry.execute("hang", {}, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "TOOL_TIMEOUT");
});

test("registry returns a structured code when a tool throws ToolError", async () => {
  const boom: ToolDefinition = {
    name: "boom",
    description: "test tool that throws ToolError",
    timeoutMs: 100,
    parameters: { type: "object", properties: {} },
    async execute() {
      const { ToolError } = await import("../src/domain/tools.ts");
      throw new ToolError("PATH_OUTSIDE_WORKSPACE", "路径必须位于当前工作区内");
    },
  };
  const registry = new ToolRegistry([boom]);
  const result = await registry.execute("boom", {}, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "PATH_OUTSIDE_WORKSPACE");
});
