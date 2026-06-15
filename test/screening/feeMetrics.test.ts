import { expect, test, vi } from "vitest";
import { getPoolFeePerTvl24h } from "../../src/screening/feeMetrics.js";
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
