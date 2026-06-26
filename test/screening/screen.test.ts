import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { insertPosition } from "../../src/db/repos/positions.js";
import { setCooldown } from "../../src/db/repos/cooldowns.js";
import { blacklistAdd, blocklistAdd } from "../../src/db/repos/lists.js";
import { fetchEligiblePools } from "../../src/screening/screen.js";
import { makeTestContext } from "../helpers/chain.js";

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function raw(over: Record<string, unknown> = {}) {
  return {
    pool_address: "PoolA", name: "X-SOL", tvl: 50000, volume: 20000, fee_active_tvl_ratio: 0.1,
    volatility: 0.2, dlmm_params: { bin_step: 100 }, base_token_holders: 1000, pool_type: "dlmm",
    swap_count: 200, unique_traders: 100,
    token_x: { address: "MintX", symbol: "X", market_cap: 500000, organic_score: 80, dev: "DevA" },
    token_y: { address: "So11111111111111111111111111111111111111112", symbol: "SOL", organic_score: 90 },
    ...over,
  };
}

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("returns ranked candidates, excludes nothing when DB empty", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [raw(), raw({ pool_address: "PoolB", volume: 30000, fee_active_tvl_ratio: 0.2, token_x: { address: "MintY", symbol: "Y", market_cap: 500000, organic_score: 80, dev: "DevB" } })] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await fetchEligiblePools(ctx, db, { now: 1000 });
  expect(out.candidates.map((c) => c.poolAddress)).toEqual(["PoolB", "PoolA"]);
  expect(out.candidates[0].volume).toBeGreaterThan(out.candidates[1].volume);
});

test("excludes occupied pools, occupied mints, cooldowns, blacklist, blocklist", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [raw()] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });

  insertPosition(db, { id: "pos1", pool: "PoolA", base_mint: "Other", quote_mint: "So111", strategy: "spot", bin_lower: 0, bin_upper: 1, deploy_amount_sol: 1, deploy_params: {}, deployed_at: 1 });
  let out = await fetchEligiblePools(ctx, db, { now: 1000 });
  expect(out.candidates).toHaveLength(0);

  db = openDb(":memory:");
  setCooldown(db, "MintX", 5000, "x");
  out = await fetchEligiblePools(ctx, db, { now: 1000 });
  expect(out.candidates).toHaveLength(0);

  db = openDb(":memory:");
  blacklistAdd(db, "MintX", "rug", 1);
  out = await fetchEligiblePools(ctx, db, { now: 1000 });
  expect(out.candidates).toHaveLength(0);

  db = openDb(":memory:");
  blocklistAdd(db, "DevA", "bad", 1);
  out = await fetchEligiblePools(ctx, db, { now: 1000 });
  expect(out.candidates).toHaveLength(0);
});

test("respects limit", async () => {
  const data = Array.from({ length: 5 }, (_, i) => raw({ pool_address: `P${i}`, token_x: { address: `M${i}`, symbol: "X", market_cap: 500000, organic_score: 80, dev: `D${i}` } }));
  const fetchImpl = vi.fn(async () => jsonResponse({ data })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await fetchEligiblePools(ctx, db, { now: 1000, limit: 2 });
  expect(out.candidates).toHaveLength(2);
});
