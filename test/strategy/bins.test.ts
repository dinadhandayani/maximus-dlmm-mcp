import { expect, test } from "vitest";
import { suggestBins, estimateCoveragePct, type BinSuggestionConfig } from "../../src/strategy/bins.js";

const cfg: BinSuggestionConfig = {
  minBins: 35,
  maxBins: 69,
  volatilitySaturation: 5,
};

test("unusable volatility (0/NaN/negative) fails safe to minBins sol-side", () => {
  for (const vol of [0, NaN, -1, Infinity]) {
    const s = suggestBins({ volatility: vol, binStep: 100, side: "sol" }, cfg);
    expect(s.binsBelow).toBe(35);
    expect(s.binsAbove).toBe(0);
    expect(s.basis).toMatch(/unusable/i);
  }
});

test("volatility at saturation reaches maxBins", () => {
  const s = suggestBins({ volatility: 5, binStep: 100, side: "sol" }, cfg);
  expect(s.binsBelow).toBe(69);
  expect(s.binsAbove).toBe(0);
});

test("volatility above saturation clamps to maxBins", () => {
  const s = suggestBins({ volatility: 8, binStep: 100, side: "sol" }, cfg);
  expect(s.binsBelow).toBe(69);
});

test("half-saturation volatility lands near the midpoint", () => {
  // vol=2.5 → t=0.5 → 35 + 0.5*(69-35) = 52
  const s = suggestBins({ volatility: 2.5, binStep: 100, side: "sol" }, cfg);
  expect(s.binsBelow).toBe(52);
});

test("token-side mirrors: binsBelow forced 0, binsAbove filled", () => {
  const s = suggestBins({ volatility: 4, binStep: 80, side: "token" }, cfg);
  expect(s.binsBelow).toBe(0);
  expect(s.binsAbove).toBeGreaterThan(35);
});

test("sol-side never suggests bins above the active bin", () => {
  const s = suggestBins({ volatility: 9, binStep: 25, side: "sol" }, cfg);
  expect(s.binsAbove).toBe(0);
});

test("coverage signs: sol negative lowerPct / zero upperPct; token the reverse", () => {
  const sol = suggestBins({ volatility: 3, binStep: 100, side: "sol" }, cfg);
  expect(sol.lowerPct).toBeLessThan(0);
  expect(sol.upperPct).toBe(0);
  expect(sol.coveragePct).toBeCloseTo(Math.abs(sol.lowerPct));

  const tok = suggestBins({ volatility: 3, binStep: 100, side: "token" }, cfg);
  expect(tok.upperPct).toBeGreaterThan(0);
  expect(tok.lowerPct).toBe(0);
  expect(tok.coveragePct).toBeCloseTo(tok.upperPct);
});

test("custom config overrides min/max/saturation", () => {
  const custom: BinSuggestionConfig = { minBins: 20, maxBins: 40, volatilitySaturation: 3 };
  // vol = sat → maxBins (40)
  expect(suggestBins({ volatility: 3, binStep: 50, side: "sol" }, custom).binsBelow).toBe(40);
  // vol = 0 → minBins (20)
  expect(suggestBins({ volatility: 0, binStep: 50, side: "sol" }, custom).binsBelow).toBe(20);
});

test("estimateCoveragePct is monotonic and zero at zero bins", () => {
  expect(estimateCoveragePct(0, 100, false)).toBe(0);
  // more bins below → deeper (more negative) coverage
  const c10 = estimateCoveragePct(10, 100, false);
  const c35 = estimateCoveragePct(35, 100, false);
  expect(c35).toBeLessThan(c10);
  // above is the mirror sign
  expect(estimateCoveragePct(10, 100, true)).toBeGreaterThan(0);
});
