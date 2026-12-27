import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverMcpServers, McpManager } from "../src/application/mcp-manager.ts";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-echo-server.mjs");

let root = "";
let home = "";
let workspace = "";

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "web-agent-mcp-"));
  home = path.join(root, "home");
  workspace = path.join(root, "workspace");
  await fs.mkdir(path.join(home, ".codex"), { recursive: true });
  await fs.mkdir(workspace, { recursive: true });

  // user-level: Claude user scope + Codex config.toml + Cursor
  await fs.writeFile(
    path.join(home, ".claude.json"),
    JSON.stringify({ mcpServers: { "user-claude": { command: "node", args: ["a.js"] } } }),
    "utf8",
  );
  await fs.writeFile(
    path.join(home, ".codex", "config.toml"),
    '[mcp_servers.codex-http]\nurl = "https://example.test/mcp"\nbearer_token_env_var = "WEB_AGENT_TEST_TOKEN"\n\n[mcp_servers.codex-stdio]\ncommand = "npx"\nargs = ["-y", "some-mcp"]\n',
    "utf8",
  );
  process.env.WEB_AGENT_TEST_TOKEN = "tok-123";
  // project-level: Claude .mcp.json overrides user-claude + adds the echo fixture; VS Code servers map
  await fs.writeFile(
    path.join(workspace, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "user-claude": { command: "node", args: ["override.js"] },
        echo: { command: process.execPath, args: [fixture] },
        broken: { command: "definitely-not-a-real-command-xyz" },
      },
    }),
    "utf8",
  );
  await fs.mkdir(path.join(workspace, ".vscode"), { recursive: true });
  await fs.writeFile(
    path.join(workspace, ".vscode", "mcp.json"),
    JSON.stringify({ servers: { "vscode-remote": { type: "http", url: "https://remote.test/mcp" } } }),
    "utf8",
  );
});

after(async () => {
  delete process.env.WEB_AGENT_TEST_TOKEN;
  await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
});

test("discovers servers from claude/codex/cursor/vscode configs, project overrides user", async () => {
  const servers = await discoverMcpServers(workspace, home);
  const byName = new Map(servers.map((server) => [server.name, server]));
  assert.deepEqual([...byName.keys()].sort(), ["broken", "codex-http", "codex-stdio", "echo", "user-claude", "vscode-remote"]);
  // project .mcp.json wins over ~/.claude.json
  assert.deepEqual(byName.get("user-claude")!.args, ["override.js"]);
  assert.equal(byName.get("user-claude")!.source, ".mcp.json");
  // codex config.toml → http + bearer header + stdio
  const codexHttp = byName.get("codex-http")!;
  assert.equal(codexHttp.transport, "http");
  assert.equal(codexHttp.url, "https://example.test/mcp");
  assert.equal(codexHttp.headers?.Authorization, "Bearer tok-123");
  assert.equal(byName.get("codex-stdio")!.command, "npx");
  // vscode servers map
  assert.equal(byName.get("vscode-remote")!.transport, "http");
});

test("prepare() starts the stdio server, lists tools and calls them", async () => {
  // A separate workspace + empty home: only the echo fixture and one dead command are configured,
  // so prepare() never tries to reach the remote / npx servers used by the discovery test.
  const isolated = await fs.mkdtemp(path.join(root, "isolated-"));
  const isolatedHome = path.join(isolated, "home");
  const isolatedWs = path.join(isolated, "ws");
  await fs.mkdir(isolatedHome, { recursive: true });
  await fs.mkdir(isolatedWs, { recursive: true });
  await fs.writeFile(
    path.join(isolatedWs, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        echo: { command: process.execPath, args: [fixture] },
        broken: { command: "definitely-not-a-real-command-xyz" },
      },
    }),
    "utf8",
  );
  const manager = new McpManager({ homeDir: isolatedHome });
  try {
    const scope = await manager.prepare(isolatedWs);
    const names = scope.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ["mcp__echo__echo", "mcp__echo__fail"]);
    const echo = scope.tools.find((tool) => tool.name === "mcp__echo__echo")!;
    assert.equal(echo.description, "Echo text back with a prefix");
    assert.equal((echo.inputSchema as { type?: string }).type, "object");

    const ok = await scope.call("mcp__echo__echo", { text: "hi" });
    assert.equal(ok.ok, true);
    assert.equal(ok.content, "echo:hi");

    const failed = await scope.call("mcp__echo__fail", {});
    assert.equal(failed.ok, false);
    assert.equal(failed.content, "boom");

    // the unreachable "broken" server is reported as a note, not a crash
    assert.ok(scope.notes.some((note) => note.includes("broken")));
  } finally {
    await manager.close();
  }
});
