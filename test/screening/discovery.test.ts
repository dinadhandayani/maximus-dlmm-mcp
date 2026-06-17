import { expect, test, vi } from "vitest";
import { discoverPools, POOL_DISCOVERY_BASE } from "../../src/screening/discovery.js";
import { DEFAULT_SCREENING_CONFIG } from "../../src/screening/types.js";
import { makeTestContext } from "../helpers/chain.js";

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response;
}

const SOL = "So11111111111111111111111111111111111111112";

const rawPool = {
  pool_address: "PoolA",
  name: "X-SOL",
  tvl: 50000,
  volume: 20000,
  fee_active_tvl_ratio: 0.1,
  volatility: 0.2,
  dlmm_params: { bin_step: 100 },
  base_token_holders: 1000,
  pool_type: "dlmm",
  base_token_has_critical_warnings: false,
  base_token_has_high_supply_concentration: false,
  base_token_has_high_single_ownership: false,
  quote_token_has_critical_warnings: false,
  token_x: { address: "MintX", symbol: "X", market_cap: 500000, organic_score: 80, launchpad: "pump.fun", dev: "DevA", created_at: 1_000_000 },
  token_y: { address: SOL, symbol: "SOL", organic_score: 90 },
};

test("normalizes raw discovery JSON to ScreenPool", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [rawPool] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const pools = await discoverPools(ctx, DEFAULT_SCREENING_CONFIG);
  expect(pools).toHaveLength(1);
  const p = pools[0];
  expect(p.poolAddress).toBe("PoolA");
  expect(p.baseMint).toBe("MintX");
  expect(p.baseOrganic).toBe(80);
  expect(p.quoteOrganic).toBe(90);
  expect(p.binStep).toBe(100);
  expect(p.holders).toBe(1000);
  expect(p.dev).toBe("DevA");
  expect(p.quoteMint).toBe(SOL);
  expect(p.quoteSymbol).toBe("SOL");
});

test("solQuoteOnly (default) drops non-SOL-quoted pools", async () => {
  const usdcPool = { ...rawPool, pool_address: "PoolUSDC", token_y: { address: "EPjF...USDC", symbol: "USDC" } };
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [rawPool, usdcPool] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const pools = await discoverPools(ctx, DEFAULT_SCREENING_CONFIG);
  expect(pools.map((p) => p.poolAddress)).toEqual(["PoolA"]);
});

test("solQuoteOnly=false keeps non-SOL-quoted pools", async () => {
  const usdcPool = { ...rawPool, pool_address: "PoolUSDC", token_y: { address: "EPjF...USDC", symbol: "USDC" } };
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [rawPool, usdcPool] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const pools = await discoverPools(ctx, { ...DEFAULT_SCREENING_CONFIG, solQuoteOnly: false });
  expect(pools.map((p) => p.poolAddress).sort()).toEqual(["PoolA", "PoolUSDC"]);
});

test("calls the discovery endpoint with timeframe + category", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  await discoverPools(ctx, DEFAULT_SCREENING_CONFIG);
  const url = String((fetchImpl as any).mock.calls[0][0]);
  expect(url.startsWith(POOL_DISCOVERY_BASE)).toBe(true);
  expect(url).toContain("timeframe=5m");
  expect(url).toContain("category=trending");
});

test("http error returns empty array (no throw)", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({}, false)) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  expect(await discoverPools(ctx, DEFAULT_SCREENING_CONFIG)).toEqual([]);
});

test("normalizes priceChangePct and priceTrend", async () => {
  const raw = {
    pool_address: "PoolA", name: "X-SOL", tvl: 50000, volume: 20000, fee_active_tvl_ratio: 0.1,
    volatility: 0.2, dlmm_params: { bin_step: 100 }, base_token_holders: 1000, pool_type: "dlmm",
    pool_price_change_pct: -42.5, price_trend: "down",
    token_x: { address: "MintX", symbol: "X", market_cap: 500000, organic_score: 80 },
    token_y: { address: SOL, symbol: "SOL", organic_score: 90 },
  };
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [raw] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const pools = await discoverPools(ctx, DEFAULT_SCREENING_CONFIG);
  expect(pools[0].priceChangePct).toBeCloseTo(-42.5);
  expect(pools[0].priceTrend).toBe("down");
});

test("priceChangePct defaults to 0 and priceTrend to null when absent", async () => {
  const raw = { pool_address: "PoolB", dlmm_params: { bin_step: 100 }, token_x: { address: "M" }, token_y: {} };
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [raw] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const pools = await discoverPools(ctx, { ...DEFAULT_SCREENING_CONFIG, solQuoteOnly: false });
  expect(pools[0].priceChangePct).toBe(0);
  expect(pools[0].priceTrend).toBeNull();
});
