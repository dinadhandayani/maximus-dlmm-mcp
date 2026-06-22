import { beforeEach, expect, test, vi } from "vitest";
import { getCandles, _clearCandleCache } from "../../src/screening/candles.js";
import { makeTestContext } from "../helpers/chain.js";

beforeEach(() => _clearCandleCache());

/** GeckoTerminal JSON:API shape: { data: { attributes: { ohlcv_list: [[t,o,h,l,c,v],...] } } } */
function geckoResponse(rows: number[][]) {
  return { data: { id: "x", type: "ohlcv_request_response", attributes: { ohlcv_list: rows } } };
}

function ctxWith(body: unknown, ok = true) {
  const fetchImpl = vi.fn(async () => ({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as Response) as unknown as typeof fetch;
  return { ctx: makeTestContext({ fetchImpl }), fetchImpl };
}

test("getCandles: parses GeckoTerminal ohlcv_list into Candle[] sorted oldest→newest", async () => {
  const rows = [
    [1782102300, 0.00001, 0.000011, 0.000009, 0.0000095, 500],
    [1782600000, 0.0000095, 0.000012, 0.000008, 0.00001, 800],
  ];
  const { ctx, fetchImpl } = ctxWith(geckoResponse(rows));
  const out = await getCandles(ctx, "PoolA");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(out).toHaveLength(2);
  expect(out[0].time).toBeLessThan(out[1].time); // oldest → newest
  expect(out[0].close).toBe(0.0000095);
  expect(out[1].open).toBe(0.0000095);
});

test("getCandles: non-OK response → empty array", async () => {
  const { ctx } = ctxWith({}, false);
  const out = await getCandles(ctx, "PoolA");
  expect(out).toEqual([]);
});

test("getCandles: empty ohlcv_list → empty array", async () => {
  const { ctx } = ctxWith(geckoResponse([]));
  expect(await getCandles(ctx, "PoolA")).toEqual([]);
});

test("getCandles: malformed rows (non-array, < 6 fields) → filtered out", async () => {
  const rows: unknown[] = [
    [1, 2, 3], // too short
    "garbage",
    [1782102300, 0.1, 0.2, 0.05, 0.15, 100], // valid
  ];
  const body = { data: { attributes: { ohlcv_list: rows } } };
  const { ctx } = ctxWith(body);
  const out = await getCandles(ctx, "PoolA");
  expect(out).toHaveLength(1);
  expect(out[0].close).toBe(0.15);
});

test("getCandles: fetch throws → fail-safe empty array (no throw)", async () => {
  const fetchImpl = vi.fn(async () => { throw new Error("network"); }) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  await expect(getCandles(ctx, "PoolA")).resolves.toEqual([]);
});

test("getCandles: cache dedup — 2 calls same pool/interval within TTL → 1 fetch", async () => {
  const { ctx, fetchImpl } = ctxWith(geckoResponse([[1, 1, 2, 0.5, 1.5, 10]]));
  await getCandles(ctx, "PoolA");
  await getCandles(ctx, "PoolA");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test("getCandles: different intervals → independent (no cache collision)", async () => {
  const { ctx, fetchImpl } = ctxWith(geckoResponse([[1, 1, 2, 0.5, 1.5, 10]]));
  await getCandles(ctx, "PoolA", { interval: "5m" });
  await getCandles(ctx, "PoolA", { interval: "15m" });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});
