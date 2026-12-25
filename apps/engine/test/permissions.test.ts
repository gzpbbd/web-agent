import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyToolRisk,
  decidePermission,
  isDangerousCommand,
} from "../src/domain/permissions.ts";

test("full-access allows everything", () => {
  assert.equal(decidePermission("full-access", "run_shell", { command: "rm -rf /" }).action, "allow");
  assert.equal(decidePermission("full-access", "write_file", { path: "a" }).action, "allow");
});

test("auto allows safe operations and denies dangerous shell", () => {
  assert.equal(decidePermission("auto", "read_file", { path: "a" }).action, "allow");
  assert.equal(decidePermission("auto", "run_shell", { command: "pnpm test" }).action, "allow");
  assert.equal(decidePermission("auto", "run_shell", { command: "rm -rf /" }).action, "deny");
  assert.equal(decidePermission("auto", "write_file", { path: "a" }).action, "allow");
});

test("manual asks for every non-read tool", () => {
  assert.equal(decidePermission("manual", "read_file", { path: "a" }).action, "allow");
  assert.equal(decidePermission("manual", "write_file", { path: "a" }).action, "ask");
  assert.equal(decidePermission("manual", "run_shell", { command: "pnpm test" }).action, "ask");
  assert.equal(decidePermission("manual", "run_shell", { command: "rm -rf /" }).action, "deny");
});

test("detects destructive commands", () => {
  for (const command of [
    "rm -rf /",
    "rm -rf /*",
    "mkfs.ext4 /dev/sda",
    "shutdown now",
    "git reset --hard HEAD",
  ]) {
    assert.equal(isDangerousCommand(command), true, command);
  }
  for (const command of ["pnpm test", "git status", "echo hello"]) {
    assert.equal(isDangerousCommand(command), false, command);
  }
});

test("classifies tool risk", () => {
  assert.equal(classifyToolRisk("read_file", {}), "read");
  assert.equal(classifyToolRisk("todo_write", {}), "plan");
  assert.equal(classifyToolRisk("run_shell", {}), "shell");
  assert.equal(classifyToolRisk("write_file", {}), "write");
  assert.equal(classifyToolRisk("read_process", {}), "write");
  assert.equal(classifyToolRisk("kill_process", {}), "write");
});

test("orchestration tools (ask_user, subagents) never need approval in any mode", () => {
  for (const mode of ["full-access", "auto", "manual"] as const) {
    for (const tool of ["ask_user", "spawn_agent", "wait_agent", "send_input", "close_agent"]) {
      assert.equal(decidePermission(mode, tool, {}).action, "allow", `${mode}:${tool}`);
    }
  }
  // Children inherit the parent's mode, so their own writes stay gated.
  assert.equal(decidePermission("manual", "run_shell", { command: "pnpm install" }).action, "ask");
});
