import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { makeTestContext } from "../helpers/chain.js";

// Mock the wallet read so we control free SOL without an RPC/Helius call.
const getWalletBalances = vi.fn(async () => ({ wallet: "w", solBalance: 2.5, tokens: [] }));
vi.mock("../../src/chain/balances.js", () => ({ getWalletBalances: (...a: unknown[]) => getWalletBalances(...(a as [])) }));

const { buildScreeningContext } = await import("../../src/screening/context.js");

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function raw(over: Record<string, unknown> = {}) {
  return {
    pool_address: "PoolA", name: "X-SOL", tvl: 50000, volume: 20000, fee_active_tvl_ratio: 0.1,
    volatility: 0.2, dlmm_params: { bin_step: 100 }, base_token_holders: 1000, pool_type: "dlmm",
    token_x: { address: "MintX", symbol: "X", market_cap: 500000, organic_score: 80, dev: "DevA" },
    token_y: { address: "So11111111111111111111111111111111111111112", symbol: "SOL", organic_score: 90 },
    ...over,
  };
}

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
  getWalletBalances.mockClear();
  getWalletBalances.mockResolvedValue({ wallet: "w", solBalance: 2.5, tokens: [] });
});

test("bundles wallet + sizing + gates + compact shortlist (no priceTrend/score)", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [raw()] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await buildScreeningContext(ctx, db, { now: 1000 });

  expect(out.wallet.freeSol).toBe(2.5);
  expect(out.sizing.perPositionSol).toBeGreaterThan(0);
  expect(out.sizing.caps.maxPositionSol).toBe(100); // default config
  expect(out.gates).toEqual({ minEntryVol24hUsd: 50000, minEntryDailyYieldPct: 1.0, slPct: -20, oorWaitMin: 30 });

  expect(out.shortlist).toHaveLength(1);
  const p = out.shortlist[0];
  expect(p).toMatchObject({ pool: "PoolA", baseMint: "MintX", symbol: "X-SOL", tvl: 50000, feeTvl: 0.1, binStep: 100, holders: 1000, warnings: false });
  // distilled: verbose fields stripped
  expect(p).not.toHaveProperty("priceTrend");
  expect(p).not.toHaveProperty("score");
  // advisory bin suggestion is folded in (sol-side default), scaled by the pool's volatility
  expect(p.suggestedBins).toBeDefined();
  expect(p.suggestedBins.binsAbove).toBe(0); // sol-side
  expect(p.suggestedBins.binsBelow).toBeGreaterThanOrEqual(35);
  expect(p.suggestedBins.basis).toMatch(/vol=/i);
});

test("wallet read failure is fail-safe → freeSol 0, shortlist still built", async () => {
  getWalletBalances.mockRejectedValueOnce(new Error("rpc down"));
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [raw()] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await buildScreeningContext(ctx, db, { now: 1000 });
  expect(out.wallet.freeSol).toBe(0);
  expect(out.shortlist).toHaveLength(1);
});

test("empty discovery → empty shortlist (runner short-circuits, no LLM)", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await buildScreeningContext(ctx, db, { now: 1000 });
  expect(out.shortlist).toEqual([]);
});
