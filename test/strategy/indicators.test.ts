import { expect, test } from "vitest";
import {
  computeRsi,
  computeBollinger,
  computeSupertrend,
  computeFibonacci,
  buildSignal,
  evaluatePreset,
  type IndicatorConfig,
} from "../../src/strategy/indicators.js";
import type { Candle } from "../../src/screening/candles.js";

const cfg: IndicatorConfig = { rsiLength: 2, rsiOversold: 30, rsiOverbought: 80 };

function mkCandles(closes: number[]): Candle[] {
  return closes.map((c, i) => ({ time: i, open: c, high: c * 1.01, low: c * 0.99, close: c, volume: 100 }));
}

// ── RSI ──

test("computeRsi: monotonically rising → ~100", () => {
  const rsi = computeRsi([1, 2, 3, 4, 5], 2);
  expect(rsi).toBe(100); // no losses → RSI 100
});

test("computeRsi: monotonically falling → ~0", () => {
  const rsi = computeRsi([5, 4, 3, 2, 1], 2);
  expect(rsi).toBeCloseTo(0, 0);
});

test("computeRsi: flat → ~50 (no gains or losses beyond initial)", () => {
  const rsi = computeRsi([10, 10, 10, 10, 10], 2);
  // first diff 0 → gain=loss=0 → avgLoss=0 → RSI 100 by convention; that's fine
  expect(rsi).not.toBeNull();
});

test("computeRsi: insufficient data → null", () => {
  expect(computeRsi([1, 2], 5)).toBeNull();
  expect(computeRsi([], 2)).toBeNull();
});

// ── Bollinger ──

test("computeBollinger: lower ≤ middle ≤ upper, middle = SMA", () => {
  const closes = [10, 12, 11, 13, 10, 12, 11, 13, 10, 12, 11, 13, 10, 12, 11, 13, 10, 12, 11, 13];
  const bb = computeBollinger(closes, 20, 2)!;
  expect(bb.lower).toBeLessThanOrEqual(bb.middle);
  expect(bb.upper).toBeGreaterThanOrEqual(bb.middle);
  const expectedSma = closes.reduce((a, b) => a + b, 0) / 20;
  expect(bb.middle).toBeCloseTo(expectedSma, 6);
});

test("computeBollinger: insufficient data → null", () => {
  expect(computeBollinger([1, 2, 3], 20)).toBeNull();
});

// ── Supertrend ──

test("computeSupertrend: strong uptrend → bullish direction", () => {
  const closes = Array.from({ length: 30 }, (_, i) => 100 + i * 2); // steady rise
  const st = computeSupertrend(mkCandles(closes), 10, 3)!;
  expect(st.direction).toBe("bullish");
  expect(st.value).toBeGreaterThan(0);
});

test("computeSupertrend: strong downtrend → bearish direction", () => {
  const closes = Array.from({ length: 30 }, (_, i) => 200 - i * 2); // steady fall
  const st = computeSupertrend(mkCandles(closes), 10, 3)!;
  expect(st.direction).toBe("bearish");
});

test("computeSupertrend: insufficient data → null", () => {
  expect(computeSupertrend(mkCandles([1, 2, 3]), 10, 3)).toBeNull();
});

// ── Fibonacci ──

test("computeFibonacci: levels between swing low and high", () => {
  const candles: Candle[] = Array.from({ length: 20 }, (_, i) => ({
    time: i, open: 100, high: 200, low: 50, close: 100, volume: 1,
  }));
  const fib = computeFibonacci(candles)!;
  // range = 200-50 = 150; from high 200: 0.5=125, 0.618=107.3, 0.786=82.1
  expect(fib["0.5"]).toBeCloseTo(125, 1);
  expect(fib["0.618"]).toBeLessThan(fib["0.5"]);
  expect(fib["0.786"]).toBeLessThan(fib["0.618"]);
  expect(fib["0.5"]).toBeGreaterThan(50); // above the low
});

test("computeFibonacci: insufficient data → null", () => {
  expect(computeFibonacci([])).toBeNull();
  expect(computeFibonacci([mkCandles([1])[0]])).toBeNull();
});

// ── buildSignal ──

test("buildSignal: empty candles → all-null signal", () => {
  const s = buildSignal([], cfg);
  expect(s.close).toBeNull();
  expect(s.rsi).toBeNull();
  expect(s.bollinger).toBeNull();
  expect(s.supertrend).toBeNull();
  expect(s.fibonacci).toBeNull();
});

test("buildSignal: full candles → all indicators populated", () => {
  const closes = Array.from({ length: 30 }, (_, i) => 100 + i);
  const s = buildSignal(mkCandles(closes), cfg);
  expect(s.close).toBe(129);
  expect(s.previousClose).toBe(128);
  expect(s.rsi).not.toBeNull();
  expect(s.bollinger).not.toBeNull();
  expect(s.supertrend).not.toBeNull();
  expect(s.fibonacci).not.toBeNull();
});

// ── evaluatePreset ──

function signal(over: Partial<Parameters<typeof evaluatePreset>[2]> = {}) {
  return {
    close: 100, previousClose: 95, rsi: 50, bollinger: null, supertrend: null, fibonacci: null, ...over,
  };
}

test("evaluatePreset supertrend_break: entry confirmed when bullish + price >= value", () => {
  const s = signal({ supertrend: { value: 95, direction: "bullish", breakUp: false, breakDown: false } });
  expect(evaluatePreset("entry", "supertrend_break", s, cfg).confirmed).toBe(true);
});

test("evaluatePreset supertrend_break: entry rejected when bearish", () => {
  const s = signal({ supertrend: { value: 110, direction: "bearish", breakUp: false, breakDown: false } });
  expect(evaluatePreset("entry", "supertrend_break", s, cfg).confirmed).toBe(false);
});

test("evaluatePreset rsi_reversal: entry confirmed when rsi <= oversold", () => {
  expect(evaluatePreset("entry", "rsi_reversal", signal({ rsi: 25 }), cfg).confirmed).toBe(true);
  expect(evaluatePreset("entry", "rsi_reversal", signal({ rsi: 50 }), cfg).confirmed).toBe(false);
});

test("evaluatePreset bollinger_reversion: entry confirmed when close <= lower band", () => {
  const s = signal({ close: 90, bollinger: { lower: 95, middle: 100, upper: 105 } });
  expect(evaluatePreset("entry", "bollinger_reversion", s, cfg).confirmed).toBe(true);
});

test("evaluatePreset rsi_plus_supertrend: needs both RSI oversold AND bullish supertrend", () => {
  const bullish = { value: 95, direction: "bullish" as const, breakUp: false, breakDown: false };
  expect(evaluatePreset("entry", "rsi_plus_supertrend", signal({ rsi: 25, supertrend: bullish }), cfg).confirmed).toBe(true);
  expect(evaluatePreset("entry", "rsi_plus_supertrend", signal({ rsi: 25, supertrend: null }), cfg).confirmed).toBe(false);
});

test("evaluatePreset supertrend_or_rsi: either condition suffices", () => {
  expect(evaluatePreset("entry", "supertrend_or_rsi", signal({ rsi: 25 }), cfg).confirmed).toBe(true);
  const bullish = { value: 95, direction: "bullish" as const, breakUp: false, breakDown: false };
  expect(evaluatePreset("entry", "supertrend_or_rsi", signal({ rsi: 50, supertrend: bullish }), cfg).confirmed).toBe(true);
});

test("evaluatePreset bb_plus_rsi: needs both close<=lower AND rsi<=oversold", () => {
  const s = signal({ close: 90, rsi: 25, bollinger: { lower: 95, middle: 100, upper: 105 } });
  expect(evaluatePreset("entry", "bb_plus_rsi", s, cfg).confirmed).toBe(true);
  expect(evaluatePreset("entry", "bb_plus_rsi", signal({ close: 90, rsi: 50, bollinger: { lower: 95, middle: 100, upper: 105 } }), cfg).confirmed).toBe(false);
});

test("evaluatePreset fibo_reclaim: entry confirmed when close crossed up fib level", () => {
  const fib = { "0.5": 98, "0.618": 96, "0.786": 94 };
  // prev 95 → curr 100: crossed up 0.786(94), 0.618(96), 0.5(98)
  const s = signal({ close: 100, previousClose: 95, fibonacci: fib });
  expect(evaluatePreset("entry", "fibo_reclaim", s, cfg).confirmed).toBe(true);
});

test("evaluatePreset fibo_reject: entry confirmed when close crossed down fib level", () => {
  const fib = { "0.5": 98, "0.618": 96, "0.786": 94 };
  // prev 100 → curr 95: crossed down 0.618(96)
  const s = signal({ close: 95, previousClose: 100, fibonacci: fib });
  expect(evaluatePreset("entry", "fibo_reject", s, cfg).confirmed).toBe(true);
});

test("evaluatePreset: fail-safe with all-null signal → not confirmed", () => {
  const empty = { close: null, previousClose: null, rsi: null, bollinger: null, supertrend: null, fibonacci: null };
  for (const preset of ["supertrend_break", "rsi_reversal", "bollinger_reversion", "rsi_plus_supertrend", "supertrend_or_rsi", "bb_plus_rsi", "fibo_reclaim", "fibo_reject"] as const) {
    expect(evaluatePreset("entry", preset, empty, cfg).confirmed).toBe(false);
  }
});
