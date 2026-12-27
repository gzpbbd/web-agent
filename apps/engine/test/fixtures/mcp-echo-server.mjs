// Tiny stdio MCP server used by the mcp-manager tests (official SDK server side).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "echo-fixture", version: "1.0.0" });
server.registerTool(
  "echo",
  {
    description: "Echo text back with a prefix",
    inputSchema: { text: z.string() },
  },
  async ({ text }) => ({ content: [{ type: "text", text: `echo:${text}` }] }),
);
server.registerTool(
  "fail",
  { description: "Return an MCP tool error", inputSchema: {} },
  async () => ({ isError: true, content: [{ type: "text", text: "boom" }] }),
);

await server.connect(new StdioServerTransport());