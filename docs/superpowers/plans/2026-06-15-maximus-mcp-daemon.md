# Maximus MCP Server + Daemon (Plan 7)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose the system as an MCP server the external agent harness calls, and wire the daemon: load env → open+seed DB → build `ChainContext` + shared mutex → start the guardian loop → serve the MCP tools over HTTP with bearer auth.

**Architecture:** Tool handlers live in a pure-ish registry (`buildTools()`) decoupled from the MCP SDK and unit-testable with fakes; each takes a `ToolContext = { ctx, db, mutex }`. Read tools call the chain/screening/DB functions directly; write tools run inside the shared mutex (the SAME mutex the guardian uses, so harness writes and guardian actions never sign concurrently) and append an `actor: "harness"` decision. A thin server module registers the registry on an `McpServer` and serves it over HTTP with a bearer-token gate, bound to localhost by default. `daemon.ts` is the composition root.

**Tech Stack:** TypeScript, Node ESM, `@modelcontextprotocol/sdk`, `zod`, `vitest`. Builds on Plans 1–6.

This is Plan 7 of 7 — the final plan. Ships the complete daemon: tool registry (unit-tested), auth (unit-tested), server assembly, and the composition root. After this the system runs end-to-end (guardian + MCP) against a real wallet/RPC in `DRY_RUN` first.

---

## Background

Existing exports to wire:
- chain: `getWalletBalances(ctx)`, `getActiveBin(ctx,pool)`, `getOnChainPositions(ctx,{priceResolver})`, `deployPosition(ctx,args)`, `closePosition(ctx,args)`, `claimFees(ctx,args)`, `swapToken(ctx,args)`, `createChainContext(env)`, `SOL_MINT`.
- screening: `screenPools(ctx,db,opts)`, `getTokenInfo(ctx,query)`, `getTokenNarrative(ctx,mint)`.
- db repos: `listOpenPositions`, `getPosition`, `insertPosition`, `closePosition as dbClosePosition`, `recordDeploy`, `appendDecision`, `recentDecisions`, `getConfig`, `setConfig`, `DEFAULT_CONFIG`, `blacklistAdd/Remove`, `blocklistAdd/Remove`, `openDb`, `seedDefaults`.
- guardian: `createMutex`, `Mutex`, `realGuardianDeps`, `runGuardianCycle`, `startGuardian`.
- config: `loadEnv() → Env`.

`positions.deploy_params` must be stored as `{ strategy, binsBelow, binsAbove, amountSol }` so the guardian's rebalance can re-center.

---

## File Structure

- `package.json` — add `@modelcontextprotocol/sdk`.
- `scripts/mcp-spike.mjs` — confirms the SDK's server/transport API.
- `src/mcp/tools.ts` — `ToolContext`, `ToolDef`, `buildTools()`.
- `src/mcp/auth.ts` — `checkBearer`.
- `src/mcp/server.ts` — `registerTools`, `startMcpHttpServer`.
- `src/daemon.ts` — `startDaemon`, `main`.
- `test/mcp/*.test.ts`, `test/daemon.test.ts`.

---

## Task 1: MCP SDK install + spike

**Files:** Modify `package.json`; Create `scripts/mcp-spike.mjs`.

- [ ] **Step 1: Install**

Run: `npm install @modelcontextprotocol/sdk@^1.0.0`
(Needs network; if sandboxed, retry unsandboxed. If it cannot install, report BLOCKED with the error.)

- [ ] **Step 2: Create `scripts/mcp-spike.mjs`**

```javascript
// Confirms the MCP SDK server + HTTP transport API we depend on.
// Run: node scripts/mcp-spike.mjs
const out = {};
try {
  const mcp = await import("@modelcontextprotocol/sdk/server/mcp.js");
  out.has_McpServer = typeof mcp.McpServer === "function";
  const inst = new mcp.McpServer({ name: "spike", version: "0.0.0" });
  out.registerTool = typeof inst.registerTool === "function";
  out.tool = typeof inst.tool === "function"; // older API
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
console.log(JSON.stringify(out, null, 2));
```

- [ ] **Step 3: Run the spike**

Run: `node scripts/mcp-spike.mjs`
Expected: `has_McpServer: true`, at least one of `registerTool`/`tool` true, `connect: true`, and `has_StreamableHTTPServerTransport: true`.

**RECORD THE OUTPUT in your report.** Tasks 3 use this to pick the exact API: prefer `registerTool(name, { description, inputSchema }, handler)` if present, else `tool(name, inputSchema, handler)`. If `StreamableHTTPServerTransport` is absent, check for `sse.js`'s `SSEServerTransport` and note it. If McpServer import path differs, report the working path. Do NOT guess silently — report what actually resolved.

- [ ] **Step 4: `npm test` (still green, no new TS) + commit**

```bash
git add -A
git commit -m "chore(mcp): add @modelcontextprotocol/sdk + API spike"
```

---

## Task 2: tool registry

**Files:** Create `src/mcp/tools.ts`; Test `test/mcp/tools.test.ts`.

- [ ] **Step 1: Write the failing test `test/mcp/tools.test.ts`**

```typescript
import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { seedDefaults, getConfig } from "../../src/db/repos/config.js";
import { getPosition } from "../../src/db/repos/positions.js";
import { isBlacklisted } from "../../src/db/repos/lists.js";
import { recentDecisions } from "../../src/db/repos/decisions.js";
import { buildTools } from "../../src/mcp/tools.js";
import { createMutex } from "../../src/guardian/mutex.js";
import { makeTestContext } from "../helpers/chain.js";
import type { ChainContext } from "../../src/chain/context.js";

let db: Database;
let tools: ReturnType<typeof buildTools>;
beforeEach(() => {
  db = openDb(":memory:");
  seedDefaults(db);
  tools = buildTools();
});

function tc(ctx: ChainContext) {
  return { ctx, db, mutex: createMutex() };
}

test("registry exposes the expected tool names", () => {
  const names = Object.keys(tools);
  for (const n of ["screen_pools", "list_positions", "get_wallet_balance", "get_active_bin", "get_token_info", "get_token_narrative", "get_recent_decisions", "get_config", "update_config", "deploy_position", "close_position", "claim_fees", "swap_token", "blacklist_add", "blacklist_remove", "blocklist_add", "blocklist_remove"]) {
    expect(names).toContain(n);
  }
});

test("update_config sets a known key and rejects unknown", async () => {
  const ctx = makeTestContext();
  await tools.update_config.handler(tc(ctx), { key: "slPct", value: -30 });
  expect(getConfig(db).slPct).toBe(-30);
  const bad = await tools.update_config.handler(tc(ctx), { key: "nope", value: 1 }) as { success: boolean };
  expect(bad.success).toBe(false);
});

test("blacklist_add adds the mint", async () => {
  const ctx = makeTestContext();
  await tools.blacklist_add.handler(tc(ctx), { mint: "MintX", reason: "rug" });
  expect(isBlacklisted(db, "MintX")).toBe(true);
});

test("deploy_position runs deploy, inserts position, logs harness decision", async () => {
  const ctx = makeTestContext({ dryRun: false });
  // stub the chain via the sdk fake: deployPosition reads pool active bin + preflight; easier to spy through ctx by stubbing sdk
  const sdk = {
    ...ctx.sdk,
    DLMM: { ...ctx.sdk.DLMM, create: async () => ({
      lbPair: { binStep: 25, tokenXMint: { toString: () => "MintX" }, tokenYMint: { toString: () => "So111" } },
      getActiveBin: async () => ({ binId: 100, price: "1" }),
      fromPricePerLamport: (n: number) => n,
      initializePositionAndAddLiquidityByStrategy: vi.fn(async () => ({})),
    }) },
    StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 },
    getBinArrayKeysCoverage: () => [{}],
    getBinArrayIndexesCoverage: () => [],
    BIN_ARRAY_FEE: 0.071,
  } as any;
  const ctx2 = makeTestContext({
    dryRun: false,
    sdk,
    connection: { getMultipleAccountsInfo: vi.fn(async () => [{ data: [] }]) } as any,
    sendTx: vi.fn(async () => "SIG"),
  });
  const res = (await tools.deploy_position.handler(tc(ctx2), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", strategy: "spot", amountSol: 1, binsBelow: 10, binsAbove: 10,
  })) as { success: boolean; position?: string };
  expect(res.success).toBe(true);
  expect(res.position).toBeTruthy();
  expect(getPosition(db, res.position!)?.status).toBe("open");
  expect(recentDecisions(db, 5)[0].action).toBe("deploy_position");
  expect(recentDecisions(db, 5)[0].actor).toBe("harness");
});

test("close_position infers pool/baseMint from the DB row", async () => {
  const ctx = makeTestContext({ dryRun: true });
  // insert a position so close can look it up
  const { insertPosition } = await import("../../src/db/repos/positions.js");
  insertPosition(db, { id: "pos1", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "spot", bin_lower: 90, bin_upper: 110, deploy_amount_sol: 1, deploy_params: {}, deployed_at: 0 });
  const res = (await tools.close_position.handler(tc(ctx), { positionAddress: "pos1" })) as { success: boolean; dryRun?: boolean };
  expect(res.success).toBe(true); // dry-run close
  expect(recentDecisions(db, 5)[0].action).toBe("close_position");
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/mcp/tools.test.ts`

- [ ] **Step 3: Implement `src/mcp/tools.ts`**

```typescript
import { z } from "zod";
import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { SOL_MINT } from "../chain/context.js";
import type { Mutex } from "../guardian/mutex.js";
import { getWalletBalances } from "../chain/balances.js";
import { getActiveBin } from "../chain/activeBin.js";
import { getOnChainPositions } from "../chain/positions.js";
import { deployPosition } from "../chain/deploy.js";
import { closePosition } from "../chain/close.js";
import { claimFees } from "../chain/claim.js";
import { swapToken } from "../chain/swap.js";
import { screenPools } from "../screening/screen.js";
import { getTokenInfo, getTokenNarrative } from "../screening/token.js";
import { listOpenPositions, getPosition, insertPosition, closePosition as dbClosePosition } from "../db/repos/positions.js";
import { recordDeploy } from "../db/repos/poolMemory.js";
import { appendDecision, recentDecisions } from "../db/repos/decisions.js";
import { getConfig, setConfig, DEFAULT_CONFIG, type RuntimeConfig } from "../db/repos/config.js";
import { blacklistAdd, blacklistRemove, blocklistAdd, blocklistRemove } from "../db/repos/lists.js";

export interface ToolContext {
  ctx: ChainContext;
  db: Database;
  mutex: Mutex;
}

export interface ToolDef {
  description: string;
  inputSchema: z.ZodRawShape;
  handler: (tc: ToolContext, args: Record<string, unknown>) => Promise<unknown>;
}

const STRATEGY = z.enum(["spot", "curve", "bid_ask"]);

/** Build the MCP tool registry. Read tools call directly; write tools run under
 *  the shared mutex and log an actor:"harness" decision. */
export function buildTools(): Record<string, ToolDef> {
  return {
    // ── Read / research ──
    screen_pools: {
      description: "Discover and rank candidate DLMM pools (excludes held/cooldown/blacklisted).",
      inputSchema: { limit: z.number().int().positive().max(50).optional() },
      handler: (t, a) => screenPools(t.ctx, t.db, { limit: a.limit as number | undefined }),
    },
    list_positions: {
      description: "List open positions with current on-chain value and PnL%.",
      inputSchema: {},
      handler: async (t) => {
        const open = listOpenPositions(t.db);
        const priceCache = new Map<string, number>();
        const onChain = await getOnChainPositions(t.ctx, {
          priceResolver: async (pool: string) => {
            if (priceCache.has(pool)) return priceCache.get(pool) as number;
            let p = 0;
            try { p = (await getActiveBin(t.ctx, pool)).price; } catch { p = 0; }
            priceCache.set(pool, p);
            return p;
          },
        });
        const byId = new Map(onChain.map((p) => [p.position, p]));
        return open.map((pos) => {
          const oc = byId.get(pos.id);
          const value = oc ? oc.currentValueSol + oc.unclaimedFeeQuote : 0;
          const pnlPct = pos.deploy_amount_sol > 0 && oc ? ((value - pos.deploy_amount_sol) / pos.deploy_amount_sol) * 100 : null;
          return {
            position: pos.id, pool: pos.pool, baseMint: pos.base_mint, strategy: pos.strategy,
            deployAmountSol: pos.deploy_amount_sol,
            inRange: oc?.inRange ?? null, currentValueSol: oc?.currentValueSol ?? null, pnlPct,
          };
        });
      },
    },
    get_wallet_balance: {
      description: "SOL + SPL token balances of the managed wallet.",
      inputSchema: {},
      handler: (t) => getWalletBalances(t.ctx),
    },
    get_active_bin: {
      description: "Current active bin + price for a pool.",
      inputSchema: { poolAddress: z.string() },
      handler: (t, a) => getActiveBin(t.ctx, a.poolAddress as string),
    },
    get_token_info: {
      description: "Jupiter token research (mcap, holders, organic score, audit bot/top-holder %).",
      inputSchema: { query: z.string() },
      handler: (t, a) => getTokenInfo(t.ctx, a.query as string),
    },
    get_token_narrative: {
      description: "ChainInsight narrative for a token mint.",
      inputSchema: { mint: z.string() },
      handler: (t, a) => getTokenNarrative(t.ctx, a.mint as string),
    },
    get_recent_decisions: {
      description: "Recent guardian/harness decisions (audit log).",
      inputSchema: { limit: z.number().int().positive().max(100).optional() },
      handler: async (t, a) => recentDecisions(t.db, (a.limit as number | undefined) ?? 20),
    },
    get_config: {
      description: "Current runtime config (guardian thresholds, etc.).",
      inputSchema: {},
      handler: async (t) => getConfig(t.db),
    },

    // ── Config / state ──
    update_config: {
      description: "Update one runtime config key (e.g. slPct, trailingDropPct, oorWaitMinutes).",
      inputSchema: { key: z.string(), value: z.number() },
      handler: async (t, a) => {
        const key = a.key as string;
        if (!(key in DEFAULT_CONFIG)) return { success: false, error: `unknown config key: ${key}` };
        setConfig(t.db, key as keyof RuntimeConfig, a.value as number);
        return { success: true, key, value: a.value };
      },
    },
    blacklist_add: {
      description: "Blacklist a token mint (excluded from screening).",
      inputSchema: { mint: z.string(), reason: z.string().optional() },
      handler: async (t, a) => { blacklistAdd(t.db, a.mint as string, (a.reason as string) ?? "", Date.now()); return { success: true }; },
    },
    blacklist_remove: {
      description: "Remove a token mint from the blacklist.",
      inputSchema: { mint: z.string() },
      handler: async (t, a) => { blacklistRemove(t.db, a.mint as string); return { success: true }; },
    },
    blocklist_add: {
      description: "Blocklist a deployer wallet (excluded from screening).",
      inputSchema: { wallet: z.string(), reason: z.string().optional() },
      handler: async (t, a) => { blocklistAdd(t.db, a.wallet as string, (a.reason as string) ?? "", Date.now()); return { success: true }; },
    },
    blocklist_remove: {
      description: "Remove a deployer wallet from the blocklist.",
      inputSchema: { wallet: z.string() },
      handler: async (t, a) => { blocklistRemove(t.db, a.wallet as string); return { success: true }; },
    },

    // ── Write / lifecycle (mutex + audit) ──
    deploy_position: {
      description: "Open a DLMM position around the active bin and add SOL liquidity.",
      inputSchema: {
        poolAddress: z.string(), baseMint: z.string(), strategy: STRATEGY.default("spot"),
        amountSol: z.number().positive(), binsBelow: z.number().int().nonnegative().default(10),
        binsAbove: z.number().int().nonnegative().default(10), reason: z.string().optional(),
      },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          const res = await deployPosition(t.ctx, {
            poolAddress: a.poolAddress as string, strategy: a.strategy as "spot" | "curve" | "bid_ask",
            amountSol: a.amountSol as number, binsBelow: a.binsBelow as number, binsAbove: a.binsAbove as number,
          });
          if (res.success && res.position && !t.ctx.dryRun) {
            insertPosition(t.db, {
              id: res.position, pool: a.poolAddress as string, base_mint: a.baseMint as string, quote_mint: SOL_MINT,
              strategy: a.strategy as string, bin_lower: res.lowerBinId ?? 0, bin_upper: res.upperBinId ?? 0,
              deploy_amount_sol: a.amountSol as number,
              deploy_params: { strategy: a.strategy, binsBelow: a.binsBelow, binsAbove: a.binsAbove, amountSol: a.amountSol },
              deployed_at: now,
            });
            recordDeploy(t.db, a.poolAddress as string, now);
          }
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "deploy_position", pool: a.poolAddress as string,
            position_id: res.position ?? null, summary: res.success ? "deployed" : "deploy failed",
            reason: (a.reason as string) ?? "", metrics: { amountSol: a.amountSol as number, dryRun: t.ctx.dryRun, success: res.success },
          });
          return res;
        }),
    },
    close_position: {
      description: "Close a position (remove liquidity + claim) and swap base→SOL.",
      inputSchema: { positionAddress: z.string(), poolAddress: z.string().optional(), baseMint: z.string().optional(), reason: z.string().optional() },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          const row = getPosition(t.db, a.positionAddress as string);
          const pool = (a.poolAddress as string) ?? row?.pool;
          const baseMint = (a.baseMint as string) ?? row?.base_mint;
          if (!pool || !baseMint) return { success: false, error: "unknown pool/baseMint; pass poolAddress and baseMint" };
          const res = await closePosition(t.ctx, { positionAddress: a.positionAddress as string, poolAddress: pool, baseMint });
          if (res.success && !t.ctx.dryRun) dbClosePosition(t.db, a.positionAddress as string, now);
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "close_position", pool, position_id: a.positionAddress as string,
            summary: res.success ? "closed" : "close failed", reason: (a.reason as string) ?? "",
            metrics: { dryRun: t.ctx.dryRun, success: res.success },
          });
          return res;
        }),
    },
    claim_fees: {
      description: "Claim accrued fees for a position.",
      inputSchema: { positionAddress: z.string(), poolAddress: z.string().optional() },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          const row = getPosition(t.db, a.positionAddress as string);
          const pool = (a.poolAddress as string) ?? row?.pool;
          if (!pool) return { success: false, error: "unknown pool; pass poolAddress" };
          const res = await claimFees(t.ctx, { positionAddress: a.positionAddress as string, poolAddress: pool });
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "claim_fees", pool, position_id: a.positionAddress as string,
            summary: res.success ? "claimed" : "claim failed", reason: "", metrics: { dryRun: t.ctx.dryRun, success: res.success },
          });
          return res;
        }),
    },
    swap_token: {
      description: "Swap one token for another via Jupiter.",
      inputSchema: { inputMint: z.string(), outputMint: z.string(), amount: z.number().positive(), slippageBps: z.number().int().optional() },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const res = await swapToken(t.ctx, {
            inputMint: a.inputMint as string, outputMint: a.outputMint as string,
            amount: a.amount as number, slippageBps: a.slippageBps as number | undefined,
          });
          appendDecision(t.db, {
            ts: Date.now(), actor: "harness", action: "swap_token", pool: null, position_id: null,
            summary: res.success ? "swapped" : "swap failed", reason: "",
            metrics: { amount: a.amount as number, dryRun: t.ctx.dryRun, success: res.success },
          });
          return res;
        }),
    },
  };
}
```

- [ ] **Step 4: Run, confirm PASS (5 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(mcp): tool registry (read + write handlers)"`

---

## Task 3: auth + server assembly

**Files:** Create `src/mcp/auth.ts`, `src/mcp/server.ts`; Test `test/mcp/auth.test.ts`.

Use the API the spike confirmed in Task 1 for `server.ts`. The code below targets the modern SDK (`registerTool` + `StreamableHTTPServerTransport`); if the spike showed `tool(...)` or a different transport, adapt the two SDK call sites accordingly and note it — keep the tool-registry wiring and auth identical.

- [ ] **Step 1: Write the failing test `test/mcp/auth.test.ts`**

```typescript
import { expect, test } from "vitest";
import { checkBearer } from "../../src/mcp/auth.js";

test("accepts the exact bearer token", () => {
  expect(checkBearer("Bearer secret123", "secret123")).toBe(true);
});

test("rejects missing, malformed, or wrong token", () => {
  expect(checkBearer(undefined, "secret123")).toBe(false);
  expect(checkBearer("secret123", "secret123")).toBe(false); // no Bearer prefix
  expect(checkBearer("Bearer wrong", "secret123")).toBe(false);
  expect(checkBearer("Bearer ", "secret123")).toBe(false);
});

test("rejects when server token is empty (misconfig)", () => {
  expect(checkBearer("Bearer ", "")).toBe(false);
  expect(checkBearer("Bearer anything", "")).toBe(false);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/mcp/auth.test.ts`

- [ ] **Step 3: Implement `src/mcp/auth.ts`**

```typescript
/** Constant-ish bearer check: true only when the header is `Bearer <token>` and
 *  matches the configured non-empty token. */
export function checkBearer(authHeader: string | undefined, token: string): boolean {
  if (!token) return false; // never accept when misconfigured with an empty token
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length);
  return provided.length > 0 && provided === token;
}
```

- [ ] **Step 4: Implement `src/mcp/server.ts`**

```typescript
import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { ToolContext, ToolDef } from "./tools.js";
import { checkBearer } from "./auth.js";

/** Register every tool in the registry on the MCP server. Results are returned as
 *  a single JSON text content block. */
export function registerTools(server: McpServer, tc: ToolContext, tools: Record<string, ToolDef>): void {
  for (const [name, def] of Object.entries(tools)) {
    server.registerTool(
      name,
      { description: def.description, inputSchema: def.inputSchema },
      async (args: Record<string, unknown>) => {
        const result = await def.handler(tc, args ?? {});
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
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
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => httpServer.listen(opts.port, opts.host ?? "127.0.0.1", resolve));
  return httpServer;
}
```

(If the spike reported a different transport/registration API, adapt these two call sites — `server.registerTool` and `StreamableHTTPServerTransport` — and note the change in your report. The auth gate and the per-request flow stay the same.)

- [ ] **Step 5: Run auth test, confirm PASS (3 tests).** `npx vitest run test/mcp/auth.test.ts`
- [ ] **Step 6: `npm run typecheck && npm test` green.** (server.ts is exercised by the daemon smoke test in Task 4; typecheck must pass here.)
- [ ] **Step 7: Commit** `git add -A && git commit -m "feat(mcp): bearer auth + HTTP server assembly"`

---

## Task 4: daemon composition root

**Files:** Create `src/daemon.ts`; Test `test/daemon.test.ts`.

- [ ] **Step 1: Write the failing test `test/daemon.test.ts`**

```typescript
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../src/db/open.js";
import { seedDefaults } from "../src/db/repos/config.js";
import { insertPosition, getPosition } from "../src/db/repos/positions.js";
import { startDaemon } from "../src/daemon.js";
import { makeTestContext } from "./helpers/chain.js";
import type { GuardianDeps } from "../src/guardian/deps.js";
import type { OnChainPosition } from "../src/chain/types.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function guardianDeps(over: Partial<GuardianDeps> = {}): GuardianDeps {
  const oc = (o: Partial<OnChainPosition> = {}): OnChainPosition => ({ position: "pos1", pool: "PoolA", baseMint: "MintX", lowerBin: 90, upperBin: 110, activeBin: 100, inRange: true, baseAmount: 0, quoteAmount: 0.5, unclaimedFeeBase: 0, unclaimedFeeQuote: 0, currentValueSol: 0.5, ...o });
  return {
    getOnChainPositions: vi.fn(async () => [oc()]),
    getActiveBin: vi.fn(async () => ({ binId: 100, price: 1 })),
    getPoolFeePerTvl24h: vi.fn(async () => 0.1),
    closePosition: vi.fn(async () => ({ success: true, txs: ["SIG"] })),
    deployPosition: vi.fn(async () => ({ success: true, position: "pos2" })),
    ...over,
  } as GuardianDeps;
}

test("startDaemon runs the guardian on its interval; stop() halts it", async () => {
  const db = openDb(":memory:");
  seedDefaults(db);
  // a -50% position so the guardian closes it, proving the loop ran
  insertPosition(db, { id: "pos1", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "spot", bin_lower: 90, bin_upper: 110, deploy_amount_sol: 1, deploy_params: { strategy: "spot", binsBelow: 10, binsAbove: 10, amountSol: 1 }, deployed_at: 0 });
  const ctx = makeTestContext({ dryRun: false });
  const d = guardianDeps();

  const handle = startDaemon({ ctx, db, guardianDeps: d, intervalMs: 1000, serveHttp: false });
  // immediate first cycle is async; flush microtasks/timers
  await vi.advanceTimersByTimeAsync(10);
  expect(getPosition(db, "pos1")?.status).toBe("closed");
  expect(d.closePosition).toHaveBeenCalled();
  handle.stop();
});

test("startDaemon with serveHttp:false does not bind a port", () => {
  const db = openDb(":memory:");
  seedDefaults(db);
  const ctx = makeTestContext();
  const handle = startDaemon({ ctx, db, guardianDeps: guardianDeps(), intervalMs: 1000, serveHttp: false });
  expect(handle.httpServer).toBeUndefined();
  handle.stop();
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/daemon.test.ts`

- [ ] **Step 3: Implement `src/daemon.ts`**

```typescript
import type http from "node:http";
import type { Database } from "better-sqlite3";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ChainContext } from "./chain/context.js";
import { createChainContext } from "./chain/context.js";
import { loadEnv } from "./config/env.js";
import { openDb } from "./db/open.js";
import { seedDefaults } from "./db/repos/config.js";
import { getConfig } from "./db/repos/config.js";
import { createMutex, type Mutex } from "./guardian/mutex.js";
import { realGuardianDeps, type GuardianDeps } from "./guardian/deps.js";
import { runGuardianCycle } from "./guardian/cycle.js";
import { startGuardian, type GuardianHandle } from "./guardian/scheduler.js";
import { buildTools } from "./mcp/tools.js";
import { registerTools, startMcpHttpServer } from "./mcp/server.js";

export interface StartDaemonOptions {
  ctx: ChainContext;
  db: Database;
  guardianDeps: GuardianDeps;
  mutex?: Mutex;
  intervalMs: number;
  /** When false (tests), skip binding the HTTP server. */
  serveHttp: boolean;
  port?: number;
  token?: string;
}

export interface DaemonHandle {
  guardian: GuardianHandle;
  httpServer?: http.Server;
  stop: () => void;
}

/**
 * Composition root: shares ONE mutex between the guardian loop and the MCP write
 * tools so harness writes and guardian actions never sign concurrently.
 */
export function startDaemon(opts: StartDaemonOptions): DaemonHandle {
  const mutex = opts.mutex ?? createMutex();
  const tc = { ctx: opts.ctx, db: opts.db, mutex };
  const tools = buildTools();

  const guardian = startGuardian({
    intervalMs: opts.intervalMs,
    cycle: () => runGuardianCycle(opts.ctx, opts.db, mutex, opts.guardianDeps, Date.now()),
  });

  let httpServer: http.Server | undefined;
  if (opts.serveHttp) {
    void startMcpHttpServer(
      () => {
        const server = new McpServer({ name: "maximus", version: "0.1.0" });
        registerTools(server, tc, tools);
        return server;
      },
      { port: opts.port ?? opts.ctx.env.MCP_PORT, token: opts.token ?? opts.ctx.env.MCP_AUTH_TOKEN },
    ).then((s) => {
      httpServer = s;
    });
  }

  return {
    guardian,
    get httpServer() {
      return httpServer;
    },
    stop: () => {
      guardian.stop();
      httpServer?.close();
    },
  };
}

/** Production entrypoint: load env, open+seed DB, build real ctx+deps, run. */
export async function main(): Promise<void> {
  const env = loadEnv();
  const db = openDb(env.DB_PATH);
  seedDefaults(db);
  const ctx = await createChainContext(env);
  const cfg = getConfig(db);
  startDaemon({
    ctx, db, guardianDeps: realGuardianDeps(),
    intervalMs: cfg.guardianIntervalMs, serveHttp: true,
  });
  // eslint-disable-next-line no-console
  console.log(`maximus daemon up — MCP on ${env.MCP_PORT}, guardian every ${cfg.guardianIntervalMs}ms, DRY_RUN=${env.DRY_RUN}`);
}
```

Also add to `package.json` scripts: `"start": "node dist/daemon.js"` and at the very BOTTOM of `daemon.ts` an ESM entry guard so `node dist/daemon.js` runs `main()`:
```typescript
if (import.meta.url === `file://${process.argv[1]}`) {
  void main();
}
```

- [ ] **Step 4: Run, confirm PASS (2 tests).**
- [ ] **Step 5: Run FULL suite `npm test` + `npm run typecheck` + `npm run build` (all green).**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(daemon): composition root wiring guardian + MCP server"`

---

## Done criteria

- `npm test` green: Plans 1–6 suites + MCP tools + auth + daemon tests.
- `node scripts/mcp-spike.mjs` confirms the MCP SDK API.
- The tool registry exposes the documented read + write tools; write tools run under the shared mutex and append an `actor:"harness"` decision; in `DRY_RUN` they simulate without DB position mutation.
- `checkBearer` rejects missing/malformed/wrong/empty-token requests; the HTTP server returns 401 without a valid bearer and binds to localhost by default.
- `startDaemon` shares ONE mutex between the guardian and MCP writes, runs the guardian on `guardianIntervalMs`, and `stop()` halts both.
- `main()` is the production entrypoint (load env → open+seed DB → real ctx/deps → start), runnable via `npm start` after `npm run build`.
- After this plan the system is complete: run with `DRY_RUN=true` first, point an MCP client at the bearer-protected HTTP endpoint, and watch the guardian manage positions deterministically.
