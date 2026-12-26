import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunEvent } from "@web-agent/contracts";
import { applyStreamEvent, type StreamingStep } from "../src/stores/chat.ts";

const delta = (value: string): RunEvent => ({ type: "message.delta", runId: "r", delta: value });
const started = (callId: string, name = "run_shell"): RunEvent => ({
  type: "tool.started",
  runId: "r",
  callId,
  name,
  arguments: { command: "echo hi" },
});
const finished = (callId: string, name = "run_shell"): RunEvent => ({
  type: "tool.finished",
  runId: "r",
  callId,
  name,
  ok: true,
  resultPreview: "hi",
  durationMs: 5,
});

test("streaming events build steps in order: text → tools → text → tools → text", () => {
  const steps: StreamingStep[] = [];
  const events = [
    delta("我先"),
    delta("看一下"),
    started("c1"),
    finished("c1"),
    delta("第二步"),
    started("c2"),
    finished("c2"),
    delta("完成"),
  ];
  for (const event of events) applyStreamEvent(steps, event);

  assert.equal(steps.length, 3);
  assert.equal(steps[0]!.text, "我先看一下");
  assert.deepEqual(steps[0]!.tools.map((tool) => [tool.callId, tool.status]), [["c1", "done"]]);
  assert.equal(steps[1]!.text, "第二步");
  assert.deepEqual(steps[1]!.tools.map((tool) => tool.callId), ["c2"]);
  assert.equal(steps[2]!.text, "完成");
  assert.equal(steps[2]!.tools.length, 0);
});

test("parallel read-only calls stay in one step; a later call opens the next step", () => {
  const steps: StreamingStep[] = [];
  const events = [
    started("a", "read_file"),
    started("b", "read_file"),
    finished("a", "read_file"),
    finished("b", "read_file"),
    started("c", "run_shell"),
    finished("c", "run_shell"),
  ];
  for (const event of events) applyStreamEvent(steps, event);

  assert.equal(steps.length, 2);
  assert.deepEqual(steps[0]!.tools.map((tool) => tool.callId), ["a", "b"]);
  assert.deepEqual(steps[1]!.tools.map((tool) => tool.callId), ["c"]);
});

test("a step that starts directly with a tool call has empty text", () => {
  const steps: StreamingStep[] = [];
  applyStreamEvent(steps, started("c1"));
  applyStreamEvent(steps, finished("c1"));
  assert.equal(steps.length, 1);
  assert.equal(steps[0]!.text, "");
  assert.equal(steps[0]!.tools[0]!.status, "done");
});