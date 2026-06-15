// Confirms the MCP SDK server + HTTP transport API we depend on.
// Run: node scripts/mcp-spike.mjs
const out = {};

// --- Try the canonical subpath exports first (as the plan expects) ---
try {
  const mcp = await import("@modelcontextprotocol/sdk/server/mcp.js");
  out.has_McpServer = typeof mcp.McpServer === "function";
  const inst = new mcp.McpServer({ name: "spike", version: "0.0.0" });
  out.registerTool = typeof inst.registerTool === "function";
  out.tool = typeof inst.tool === "function";
  out.connect = typeof inst.connect === "function";
} catch (e) {
  out.mcp_error = String(e);
}

try {
  const http = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  out.has_StreamableHTTPServerTransport = typeof http.StreamableHTTPServerTransport === "function";
} catch (e) {
  out.http_error = String(e);
}

// --- Fallback: probe actual dist paths to find working imports ---
out.fallback = {};

try {
  const mcp2 = await import("@modelcontextprotocol/sdk/dist/esm/server/mcp.js");
  out.fallback.McpServer_via_dist_esm = typeof mcp2.McpServer === "function";
  if (out.fallback.McpServer_via_dist_esm) {
    const inst2 = new mcp2.McpServer({ name: "spike2", version: "0.0.0" });
    out.fallback.registerTool = typeof inst2.registerTool === "function";
    out.fallback.tool = typeof inst2.tool === "function";
    out.fallback.connect = typeof inst2.connect === "function";
  }
} catch (e) {
  out.fallback.mcp_dist_error = String(e);
}

try {
  const http2 = await import("@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js");
  out.fallback.has_StreamableHTTPServerTransport_via_dist_esm =
    typeof http2.StreamableHTTPServerTransport === "function";
} catch (e) {
  out.fallback.streamableHttp_dist_error = String(e);
}

try {
  const sse = await import("@modelcontextprotocol/sdk/dist/esm/server/sse.js");
  out.fallback.has_SSEServerTransport_via_dist_esm = typeof sse.SSEServerTransport === "function";
} catch (e) {
  out.fallback.sse_dist_error = String(e);
}

// --- Check the single registered export: @modelcontextprotocol/sdk/server ---
try {
  const srv = await import("@modelcontextprotocol/sdk/server");
  out.fallback.server_index_exports = Object.keys(srv);
} catch (e) {
  out.fallback.server_index_error = String(e);
}

console.log(JSON.stringify(out, null, 2));
