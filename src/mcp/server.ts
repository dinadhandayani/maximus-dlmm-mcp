import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { ToolContext, ToolDef } from "./tools.js";
import { checkBearer } from "./auth.js";

/** Register every tool in the registry on the MCP server. Results are returned as
 *  a single JSON text content block. */
export function registerTools(server: McpServer, tc: ToolContext, tools: Record<string, ToolDef>): void {
  for (const [name, def] of Object.entries(tools)) {
    // We pass inputSchema as-is (z.ZodRawShape is compatible with ZodRawShapeCompat).
    // The SDK callback signature for a shaped schema is (args, extra) — we ignore extra.
    server.registerTool(
      name,
      { description: def.description, inputSchema: def.inputSchema },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async (args: any) => {
        const result = await def.handler(tc, (args ?? {}) as Record<string, unknown>);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      },
    );
  }
}

export interface McpHttpOptions {
  port: number;
  host?: string;
  token: string;
}

/**
 * Serve the MCP server over HTTP with a bearer-token gate, bound to localhost by
 * default (it controls a funded wallet — do not expose without auth). Returns the
 * node http.Server so the caller can close it.
 */
export async function startMcpHttpServer(
  buildServer: () => McpServer,
  opts: McpHttpOptions,
): Promise<http.Server> {
  const httpServer = http.createServer(async (req, res) => {
    if (!checkBearer(req.headers.authorization, opts.token)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal" }));
      }
    }
  });
  await new Promise<void>((resolve) => httpServer.listen(opts.port, opts.host ?? "127.0.0.1", resolve));
  return httpServer;
}
