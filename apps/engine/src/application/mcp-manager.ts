import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parse as parseToml } from "smol-toml";
import type { ModelToolSpec } from "../domain/model.ts";
import type { ToolContext, ToolExecutionResult, ToolExecutor } from "../domain/tools.ts";

/** One configured MCP server, normalized from any of the supported config files. */
export interface McpServerConfig {
  name: string;
  /** File the entry came from (for error messages / notes). */
  source: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
}

export interface McpToolInfo {
  /** Namespaced name exposed to the model: mcp__<server>__<tool>. */
  name: string;
  server: string;
  tool: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpScope {
  tools: McpToolInfo[];
  /** Server-level problems (bad config, failed to start) shown in the context message. */
  notes: string[];
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; content: string }>;
}

export interface McpManagerOptions {
  homeDir?: string;
  clientName?: string;
  clientVersion?: string;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
}

interface Connection {
  client: Client;
  tools: Array<{ tool: string; description: string; inputSchema: Record<string, unknown> }>;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === "string") record[key] = item;
  }
  return record;
}

function normalizeSchema(schema: unknown): Record<string, unknown> {
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    const record = { ...(schema as Record<string, unknown>) };
    if (!record.type) record.type = "object";
    return record;
  }
  return { type: "object", properties: {} };
}

/** Reads one "servers" object (`mcpServers` / `servers`) into normalized entries. */
function fromServerMap(
  map: unknown,
  source: string,
  options: { defaultType?: "stdio" | "http" } = {},
): McpServerConfig[] {
  if (!map || typeof map !== "object" || Array.isArray(map)) return [];
  const servers: McpServerConfig[] = [];
  for (const [name, raw] of Object.entries(map as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const declaredType =
      typeof entry.type === "string" && entry.type.toLowerCase() === "http" ? "http" : undefined;
    const url = typeof entry.url === "string" ? entry.url : undefined;
    const command = typeof entry.command === "string" ? entry.command : undefined;
    const transport = url ? "http" : command ? "stdio" : undefined;
    if (!transport) continue;
    void declaredType;
    void options;
    servers.push({
      name,
      source,
      transport,
      command,
      args: Array.isArray(entry.args) ? entry.args.filter((item): item is string => typeof item === "string") : undefined,
      env: asStringRecord(entry.env),
      cwd: typeof entry.cwd === "string" ? entry.cwd : undefined,
      url,
      headers: asStringRecord(entry.headers),
      enabled: entry.enabled !== false && entry.disabled !== true,
    });
  }
  return servers;
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

function parseJsonServers(text: string | null, source: string): McpServerConfig[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    // Claude Code `.mcp.json`, Cursor: { mcpServers: {...} }; VS Code `.vscode/mcp.json`: { servers: {...} }.
    return [
      ...fromServerMap(parsed.mcpServers, source),
      ...fromServerMap(parsed.servers, source),
    ];
  } catch {
    return [];
  }
}

/** Codex `~/.codex/config.toml` → `[mcp_servers.<name>]` (command/args/env/cwd or url/bearer_token_env_var/http_headers). */
function parseCodexToml(text: string | null, source: string): McpServerConfig[] {
  if (!text) return [];
  let table: Record<string, unknown>;
  try {
    const parsed = parseToml(text) as Record<string, unknown>;
    const servers = parsed.mcp_servers;
    if (!servers || typeof servers !== "object") return [];
    table = servers as Record<string, unknown>;
  } catch {
    return [];
  }
  const result: McpServerConfig[] = [];
  for (const [name, raw] of Object.entries(table)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const command = typeof entry.command === "string" ? entry.command : undefined;
    let url = typeof entry.url === "string" ? entry.url : undefined;
    void url;
    const headers = asStringRecord(entry.http_headers) ?? {};
    if (typeof entry.bearer_token_env_var === "string") {
      const token = process.env[entry.bearer_token_env_var];
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    const transport = url ? "http" : command ? "stdio" : undefined;
    if (!transport) continue;
    result.push({
      name,
      source,
      transport,
      command,
      args: Array.isArray(entry.args) ? entry.args.filter((item): item is string => typeof item === "string") : undefined,
      env: asStringRecord(entry.env),
      cwd: typeof entry.cwd === "string" ? entry.cwd : undefined,
      url,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      enabled: entry.enabled !== false,
    });
  }
  return result;
}

/**
 * Discovers MCP servers the way the popular harnesses configure them:
 * - project: `.mcp.json` (Claude Code), `.cursor/mcp.json`, `.vscode/mcp.json` (VS Code `servers`)
 * - user: `~/.claude.json` (Claude Code user scope `mcpServers`), `~/.codex/config.toml` (`mcp_servers`)
 * Project definitions override user definitions of the same server name.
 */
export async function discoverMcpServers(
  workspacePath: string,
  homeDir: string = os.homedir(),
): Promise<McpServerConfig[]> {
  const merged = new Map<string, McpServerConfig>();
  const take = (servers: McpServerConfig[]): void => {
    for (const server of servers) merged.set(server.name, server);
  };

  // user-level first (project overrides)
  take(parseJsonServers(await readText(path.join(homeDir, ".claude.json")), "~/.claude.json"));
  take(parseCodexToml(await readText(path.join(homeDir, ".codex", "config.toml")), "~/.codex/config.toml"));
  take(parseJsonServers(await readText(path.join(homeDir, ".cursor", "mcp.json")), "~/.cursor/mcp.json"));

  // project-level
  take(parseJsonServers(await readText(path.join(workspacePath, ".mcp.json")), ".mcp.json"));
  take(
    parseJsonServers(await readText(path.join(workspacePath, ".cursor", "mcp.json")), ".cursor/mcp.json"),
  );
  take(
    parseJsonServers(await readText(path.join(workspacePath, ".vscode", "mcp.json")), ".vscode/mcp.json"),
  );
  return [...merged.values()];
}

function formatCallResult(result: {
  content?: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
}): string {
  const parts: string[] = [];
  for (const item of result.content ?? []) {
    if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
    else if (item.type === "image" || item.type === "audio") {
      parts.push(`[${String(item.type)} ${String(item.mimeType ?? "")}]`);
    } else if (item.type === "resource" && item.resource && typeof item.resource === "object") {
      const resource = item.resource as Record<string, unknown>;
      parts.push(
        typeof resource.text === "string"
          ? `[resource ${String(resource.uri ?? "")}]\n${resource.text}`
          : `[resource ${String(resource.uri ?? "")}]`,
      );
    } else {
      parts.push(JSON.stringify(item));
    }
  }
  if (result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
  return parts.join("\n") || "（空结果）";
}

/**
 * Owns MCP client connections. Connections are cached per (server, config) so
 * repeated runs reuse one server process; a failed connect is not cached and is
 * retried on the next run. `prepare(workspacePath)` returns the tool list and a
 * caller for the namespaced `mcp__server__tool` names of that workspace.
 */
export class McpManager {
  private readonly connections = new Map<string, Promise<Connection>>();
  private readonly homeDir: string;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;

  constructor(options: McpManagerOptions = {}) {
    this.homeDir = options.homeDir ?? os.homedir();
    this.clientName = options.clientName ?? "web-agent";
    this.clientVersion = options.clientVersion ?? "0.6.0";
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  }

  async prepare(workspacePath: string): Promise<McpScope> {
    const servers = await discoverMcpServers(workspacePath, this.homeDir);
    const tools: McpToolInfo[] = [];
    const notes: string[] = [];
    const byName = new Map<string, { conn: Connection; tool: string }>();

    for (const server of servers) {
      if (!server.enabled) continue;
      try {
        const conn = await this.connect(server);
        for (const tool of conn.tools) {
          const name = `mcp__${safeName(server.name)}__${safeName(tool.tool)}`;
          tools.push({
            name,
            server: server.name,
            tool: tool.tool,
            description: tool.description || `MCP 工具 ${server.name}.${tool.tool}`,
            inputSchema: tool.inputSchema,
          });
          byName.set(name, { conn, tool: tool.tool });
        }
      } catch (error) {
        const note = `MCP 服务器「${server.name}」（${server.source}）连接失败：${messageOf(error)}`;
        notes.push(note);
        console.error(`[mcp] ${note}`);
      }
    }

    const callTimeoutMs = this.callTimeoutMs;
    return {
      tools,
      notes,
      async call(name, args, signal) {
        const hit = byName.get(name);
        if (!hit) return { ok: false, content: `未知的 MCP 工具：${name}` };
        try {
          const result = await hit.conn.client.callTool(
            { name: hit.tool, arguments: args },
            undefined,
            { signal, timeout: callTimeoutMs },
          );
          const payload = result as { content?: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean };
          return { ok: !payload.isError, content: formatCallResult(payload) };
        } catch (error) {
          return { ok: false, content: `MCP 工具 ${name} 调用失败：${messageOf(error)}` };
        }
      },
    };
  }

  private connect(server: McpServerConfig): Promise<Connection> {
    const key = `${server.name}:${JSON.stringify(server)}`;
    let pending = this.connections.get(key);
    if (!pending) {
      pending = this.open(server).catch((error) => {
        this.connections.delete(key);
        throw error;
      });
      this.connections.set(key, pending);
    }
    return pending;
  }

  private async open(server: McpServerConfig): Promise<Connection> {
    const client = new Client({ name: this.clientName, version: this.clientVersion });
    if (server.transport === "stdio") {
      if (!server.command) throw new Error("缺少 command");
      const transport = new StdioClientTransport({
        command: server.command,
        args: server.args ?? [],
        env: { ...getDefaultEnvironment(), ...(server.env ?? {}) },
        cwd: server.cwd,
        stderr: "ignore",
      });
      await client.connect(transport, { timeout: this.connectTimeoutMs });
    } else {
      if (!server.url) throw new Error("缺少 url");
      const transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: server.headers ? { headers: server.headers } : undefined,
      });
      await client.connect(transport, { timeout: this.connectTimeoutMs });
    }
    const listed = await client.listTools(undefined, { timeout: this.connectTimeoutMs });
    const tools = (listed.tools ?? []).map((tool) => ({
      tool: tool.name,
      description: tool.description ?? "",
      inputSchema: normalizeSchema(tool.inputSchema),
    }));
    return { client, tools };
  }

  /** Closes every live MCP client (engine shutdown / tests). */
  async close(): Promise<void> {
    const pending = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(
      pending.map(async (item) => {
        try {
          const conn = await item;
          await conn.client.close();
        } catch {
          // A connection that failed to start has nothing to close.
        }
      }),
    );
  }
}

/** Exposes the workspace's MCP tools next to the regular tools of the run. */
export class McpToolExecutor implements ToolExecutor {
  constructor(
    private readonly base: ToolExecutor,
    private readonly scope: McpScope,
  ) {}

  specs(): ModelToolSpec[] {
    return [
      ...this.base.specs(),
      ...this.scope.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      })),
    ];
  }

  isReadOnly(name: string): boolean {
    if (this.scope.tools.some((tool) => tool.name === name)) return false;
    return this.base.isReadOnly?.(name) ?? false;
  }

  async execute(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecutionResult> {
    if (!this.scope.tools.some((tool) => tool.name === name)) {
      return this.base.execute(name, args, ctx);
    }
    const result = await this.scope.call(name, args, ctx.signal);
    return result.ok
      ? { ok: true, content: result.content }
      : {
          ok: false,
          content: result.content,
          error: { code: "MCP_TOOL_ERROR", message: result.content.slice(0, 200) },
        };
  }
}