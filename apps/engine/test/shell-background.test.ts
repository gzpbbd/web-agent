import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { ToolRegistry, type ToolContext } from "../src/domain/tools.ts";
import { buildBuiltinTools, toolHelpers } from "../src/infrastructure/tools/builtin.ts";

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
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "web-agent-bg-"));
});

after(async () => {
  // Windows keeps the cwd of a just-killed child busy for a moment.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await fs.rm(workspace, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
});

test("background shell returns a process id and streams output to read_process", async () => {
  const started = await registry.execute(
    "run_shell",
    {
      command: `node -e "console.log('hello-bg');setTimeout(()=>console.log('late-bg'),400)"`,
      background: true,
    },
    context(),
  );
  assert.equal(started.ok, true);
  const processId = /processId=([0-9a-f]+)/.exec(started.content)?.[1];
  assert.ok(processId, started.content);

  const first = await registry.execute("read_process", { processId, wait_ms: 3_000 }, context());
  assert.equal(first.ok, true);
  assert.match(first.content, /hello-bg/);
  assert.match(first.content, /退出码 0/);

  // Output is consumed once: the next read only reports what is new.
  const second = await registry.execute("read_process", { processId }, context());
  assert.equal(second.ok, true);
  assert.match(second.content, /没有新输出/);
});

test("kill_process terminates a running background process", async () => {
  const started = await registry.execute(
    "run_shell",
    { command: `node -e "console.log('stay-alive');setTimeout(()=>{},60000)"`, background: true },
    context(),
  );
  const processId = /processId=([0-9a-f]+)/.exec(started.content)?.[1]!;
  const running = await registry.execute("read_process", { processId, wait_ms: 1_000 }, context());
  assert.match(running.content, /运行中/);
  assert.match(running.content, /stay-alive/);

  const killed = await registry.execute("kill_process", { processId }, context());
  assert.equal(killed.ok, true);
  const gone = await registry.execute("read_process", { processId }, context());
  assert.equal(gone.ok, false);
  assert.match(gone.content, /不存在/);
});

test("foreground run_shell still reports exit codes", async () => {
  const result = await registry.execute("run_shell", { command: "echo fg-ok" }, context());
  assert.equal(result.ok, true);
  assert.match(result.content, /退出码 0/);
  assert.match(result.content, /fg-ok/);
});

test("shell output decoding: UTF-8 passes through, OEM bytes fall back to the locale code page", async () => {
  assert.equal(toolHelpers.decodeShellOutput([Buffer.from("纯 UTF-8 输出", "utf8")]), "纯 UTF-8 输出");
  // "你好" encoded as GBK (CP936), what cmd.exe built-ins emit on zh-CN Windows.
  const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
  const locale = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase();
  if (locale.startsWith("zh")) {
    assert.equal(toolHelpers.decodeShellOutput([gbk]), "你好");
  } else {
    assert.notEqual(toolHelpers.decodeShellOutput([gbk]), "\ufffd\ufffd\ufffd\ufffd");
  }
  if (process.platform !== "win32") return;
  // Real cmd.exe: a Chinese file name listed by `dir /b` must come back readable.
  await fs.writeFile(path.join(workspace, "测试文件.txt"), "x", "utf8");
  const listed = await registry.execute("run_shell", { command: "dir /b" }, context());
  assert.equal(listed.ok, true, listed.content);
  assert.match(listed.content, /测试文件\.txt/);
});
