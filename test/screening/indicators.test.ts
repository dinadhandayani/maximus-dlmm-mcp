import { beforeEach, expect, test, vi } from "vitest";
import { enrichIndicators } from "../../src/screening/indicators.js";
import { _clearCandleCache } from "../../src/screening/candles.js";
import { makeTestContext } from "../helpers/chain.js";

const cfg = { rsiLength: 2, rsiOversold: 30, rsiOverbought: 80 };

beforeEach(() => _clearCandleCache());

/** Build a ctx whose fetchImpl returns a steady-uptrend candle series (supertrend bullish). */
function ctxWithUptrend() {
  // 30 candles rising from 100 to ~158 — strong uptrend, bullish supertrend
  const rows = Array.from({ length: 30 }, (_, i) => [
    1782102000 + i * 300, // time
    100 + i * 2, // open
    102 + i * 2, // high
    99 + i * 2, // low
    101 + i * 2, // close
    100 + i, // volume
  ]);
  const body = { data: { attributes: { ohlcv_list: rows } } };
  const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => body }) as unknown as Response) as unknown as typeof fetch;
  return makeTestContext({ fetchImpl });
}

test("enrichIndicators: top-K only; rest absent from map", async () => {
  const ctx = ctxWithUptrend();
  const pools = [
    { poolAddress: "poolA", score: 90 },
    { poolAddress: "poolB", score: 80 },
    { poolAddress: "poolC", score: 70 },
    { poolAddress: "poolD", score: 60 },
  ];
  const out = await enrichIndicators(ctx, pools, cfg, "supertrend_break", { topK: 2 });
  expect(out.has("poolA")).toBe(true);
  expect(out.has("poolB")).toBe(true);
  expect(out.has("poolC")).toBe(false); // beyond top-K
  expect(out.has("poolD")).toBe(false);
});

test("enrichIndicators: uptrend pool → supertrend_break confirmed (bullish)", async () => {
  const ctx = ctxWithUptrend();
  const out = await enrichIndicators(ctx, [{ poolAddress: "poolA", score: 90 }], cfg, "supertrend_break");
  const r = out.get("poolA")!;
  expect(r).toBeDefined();
  expect(r.signal.supertrend?.direction).toBe("bullish");
  expect(r.entry.preset).toBe("supertrend_break");
  expect(r.entry.confirmed).toBe(true);
});

test("enrichIndicators: candle fetch returns empty → pool absent from map", async () => {
  const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ data: { attributes: { ohlcv_list: [] } } }) }) as unknown as Response) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await enrichIndicators(ctx, [{ poolAddress: "poolA", score: 90 }], cfg, "supertrend_break");
  expect(out.size).toBe(0);
});

test("enrichIndicators: candle fetch throws → pool absent (fail-safe)", async () => {
  const fetchImpl = vi.fn(async () => { throw new Error("network"); }) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await enrichIndicators(ctx, [{ poolAddress: "poolA", score: 90 }], cfg, "supertrend_break");
  expect(out.size).toBe(0);
});

test("enrichIndicators: empty input → empty map", async () => {
  const ctx = ctxWithUptrend();
  const out = await enrichIndicators(ctx, [], cfg, "supertrend_break");
  expect(out.size).toBe(0);
});
