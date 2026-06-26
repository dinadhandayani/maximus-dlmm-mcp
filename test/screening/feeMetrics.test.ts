import { beforeEach, expect, test, vi } from "vitest";
import { getPoolFeePerTvl24h, getPoolMetrics24h, getPoolVolume, getPoolSnapshotMetrics, poolMetricsLogFragment, _clearPoolRowCache } from "../../src/screening/feeMetrics.js";
import { makeTestContext } from "../helpers/chain.js";

beforeEach(() => _clearPoolRowCache());

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response;
}

test("fetches the pool at 24h timeframe and normalizes percent → fraction", async () => {
  // API returns a PERCENT (8.0 = 8%/day); the dep returns the fraction 0.08.
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ pool_address: "PoolA", fee_active_tvl_ratio: 8.0 }] })) as unknown as typeof fetch;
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

test("getPoolMetrics24h prefers the API's direct daily `fee` field", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ pool_address: "PoolA", tvl: 30_000, volume: 80_000, fee_active_tvl_ratio: 3.0, fee: 900, volatility: 0.5 }] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await getPoolMetrics24h(ctx, "PoolA");
  expect(out).toEqual({ vol24hUsd: 80_000, tvlUsd: 30_000, feePerDayUsd: 900, volatility: 0.5 });
});

test("getPoolMetrics24h derives feePerDay = ratio/100*tvl when `fee` absent (ratio is a PERCENT)", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ pool_address: "PoolA", tvl: 30_000, volume: 80_000, fee_active_tvl_ratio: 2.0, volatility: 0.5 }] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await getPoolMetrics24h(ctx, "PoolA");
  expect(out).toEqual({ vol24hUsd: 80_000, tvlUsd: 30_000, feePerDayUsd: 600, volatility: 0.5 }); // 2.0% of 30k
});

test("getPoolMetrics24h falls back to active_tvl and returns null on missing fields", async () => {
  const alt = makeTestContext({ fetchImpl: (vi.fn(async () => jsonResponse({ data: [{ active_tvl: 12_000, volume: 5_000, fee_active_tvl_ratio: 10, volatility: 0.5 }] })) as unknown as typeof fetch) });
  expect(await getPoolMetrics24h(alt, "PoolA")).toEqual({ vol24hUsd: 5_000, tvlUsd: 12_000, feePerDayUsd: 1_200, volatility: 0.5 }); // 10% of 12k
  const bad = makeTestContext({ fetchImpl: (vi.fn(async () => jsonResponse({ data: [{ tvl: 30_000, volume: 80_000 }] })) as unknown as typeof fetch) });
  expect(await getPoolMetrics24h(bad, "PoolB")).toBeNull();
});

test("getPoolVolume returns row.volume for the requested timeframe", async () => {
  const captured: string[] = [];
  const fetchImpl = (async (url: unknown) => {
    captured.push(String(url));
    return { ok: true, status: 200, json: async () => ({ data: [{ volume: 12_345 }] }) } as unknown as Response;
  }) as unknown as typeof fetch;
  const ctx = { fetchImpl } as unknown as import("../../src/chain/context.js").ChainContext;
  expect(await getPoolVolume(ctx, "PoolA", "1h")).toBe(12_345);
  expect(captured[0]).toContain("timeframe=1h");
  expect(decodeURIComponent(captured[0])).toContain("pool_address=PoolA");
});

test("getPoolSnapshotMetrics returns tvl/vol/feePerTvl/volatility from one row", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ tvl: 30_000, volume: 80_000, fee_active_tvl_ratio: 0.02, volatility: 0.45 }] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  expect(await getPoolSnapshotMetrics(ctx, "PoolA")).toEqual({ tvlUsd: 30_000, vol24hUsd: 80_000, feePerTvl: 0.02, volatility: 0.45 });
});

test("poolMetricsLogFragment omits non-finite fields and returns {} on error", async () => {
  const partial = makeTestContext({ fetchImpl: (vi.fn(async () => jsonResponse({ data: [{ tvl: 12_000, volume: 5_000 }] })) as unknown as typeof fetch) });
  expect(await poolMetricsLogFragment(partial, "PoolA")).toEqual({ tvlUsd: 12_000, vol24hUsd: 5_000 });
  const down = makeTestContext({ fetchImpl: (vi.fn(async () => jsonResponse({}, false)) as unknown as typeof fetch) });
  expect(await poolMetricsLogFragment(down, "PoolB")).toEqual({});
});

test("getPoolVolume is null on non-OK, missing, or non-finite volume", async () => {
  function fetchCtx(body: unknown, ok = true) {
    const fetchImpl = (async () => ({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as Response) as unknown as typeof fetch;
    return { fetchImpl } as unknown as import("../../src/chain/context.js").ChainContext;
  }
  // Each case uses a distinct pool so the per-pool cache doesn't mask the fetch.
  expect(await getPoolVolume(fetchCtx({ data: [{ volume: 1 }] }, false), "PoolA", "1h")).toBeNull();
  expect(await getPoolVolume(fetchCtx({ data: [] }), "PoolB", "1h")).toBeNull();
  expect(await getPoolVolume(fetchCtx({ data: [{ volume: "x" }] }), "PoolC", "1h")).toBeNull();
});

// ── Cache / dedup (the bug this fix targets) ──

test("two 24h reads of the same pool in one cycle share one fetch (dedup)", async () => {
  // Regression: the guardian cycle calls getPoolFeePerTvl24h for the rule, then
  // poolMetricsLogFragment for the decision log — previously TWO identical
  // HTTP round-trips to the same /pools?timeframe=24h&pool_address=... row.
  const fetchImpl = vi.fn(async () =>
    jsonResponse({ data: [{ tvl: 30_000, volume: 80_000, fee_active_tvl_ratio: 2.0, volatility: 0.4 }] }),
  ) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  await getPoolFeePerTvl24h(ctx, "PoolA");
  await poolMetricsLogFragment(ctx, "PoolA");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test("different timeframes do NOT share cache (24h vs 1h are independent)", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ volume: 1 }] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  await getPoolMetrics24h(ctx, "PoolA");      // 24h
  await getPoolVolume(ctx, "PoolA", "1h");    // 1h — different key
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

test("cache miss after TTL expires → re-fetches", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ fee_active_tvl_ratio: 2.0 }] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  await getPoolFeePerTvl24h(ctx, "PoolA");
  vi.useFakeTimers();
  vi.advanceTimersByTime(61_000); // past the 60s TTL
  await getPoolFeePerTvl24h(ctx, "PoolA");
  vi.useRealTimers();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});
