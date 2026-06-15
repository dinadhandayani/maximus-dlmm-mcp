import { afterEach, expect, test } from "vitest";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { startMcpHttpServer, registerTools } from "../../src/mcp/server.js";
import { buildTools } from "../../src/mcp/tools.js";
import { createMutex } from "../../src/guardian/mutex.js";
import { openDb } from "../../src/db/open.js";
import { makeTestContext } from "../helpers/chain.js";

let close: (() => void) | undefined;
afterEach(() => { close?.(); close = undefined; });

test("HTTP server returns 401 without a valid bearer, before running any tool", async () => {
  const db = openDb(":memory:");
  const tc = { ctx: makeTestContext(), db, mutex: createMutex() };
  const tools = buildTools();
  const server = await startMcpHttpServer(() => {
    const s = new McpServer({ name: "t", version: "0" });
    registerTools(s, tc, tools);
    return s;
  }, { port: 0, token: "secret-xyz" });
  close = () => server.close();
  const port = (server.address() as AddressInfo).port;

  const noAuth = await fetch(`http://127.0.0.1:${port}/`, { method: "POST" });
  expect(noAuth.status).toBe(401);
  const wrong = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", headers: { authorization: "Bearer nope" } });
  expect(wrong.status).toBe(401);
});
