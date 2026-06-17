import { expect, test, vi } from "vitest";
import { getPoolFeePerTvl24h, getPoolMetrics24h } from "../../src/screening/feeMetrics.js";
import { makeTestContext } from "../helpers/chain.js";

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response;
}

test("fetches the pool at 24h timeframe and returns fee_active_tvl_ratio", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ pool_address: "PoolA", fee_active_tvl_ratio: 0.08 }] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await getPoolFeePerTvl24h(ctx, "PoolA");
  expect(out).toBeCloseTo(0.08);
  const url = String((fetchImpl as any).mock.calls[0][0]);
  expect(url).toContain("timeframe=24h");
  expect(url).toContain("PoolA");
});

test("returns null when pool not found or http error", async () => {
  const err = makeTestContext({ fetchImpl: (vi.fn(async () => jsonResponse({}, false)) as unknown as typeof fetch) });
  expect(await getPoolFeePerTvl24h(err, "PoolA")).toBeNull();
  const empty = makeTestContext({ fetchImpl: (vi.fn(async () => jsonResponse({ data: [] })) as unknown as typeof fetch) });
  expect(await getPoolFeePerTvl24h(empty, "PoolA")).toBeNull();
});

test("getPoolMetrics24h returns vol/tvl and derives feePerDay = ratio*tvl", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ pool_address: "PoolA", tvl: 30_000, volume: 80_000, fee_active_tvl_ratio: 0.02 }] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await getPoolMetrics24h(ctx, "PoolA");
  expect(out).toEqual({ vol24hUsd: 80_000, tvlUsd: 30_000, feePerDayUsd: 600 });
});

test("getPoolMetrics24h falls back to active_tvl and returns null on missing fields", async () => {
  const alt = makeTestContext({ fetchImpl: (vi.fn(async () => jsonResponse({ data: [{ active_tvl: 12_000, volume: 5_000, fee_active_tvl_ratio: 0.1 }] })) as unknown as typeof fetch) });
  expect(await getPoolMetrics24h(alt, "PoolA")).toEqual({ vol24hUsd: 5_000, tvlUsd: 12_000, feePerDayUsd: 1_200 });
  const bad = makeTestContext({ fetchImpl: (vi.fn(async () => jsonResponse({ data: [{ tvl: 30_000, volume: 80_000 }] })) as unknown as typeof fetch) });
  expect(await getPoolMetrics24h(bad, "PoolA")).toBeNull();
});
