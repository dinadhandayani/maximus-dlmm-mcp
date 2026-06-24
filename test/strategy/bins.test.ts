import { expect, test } from "vitest";
import { suggestBins, estimateCoveragePct, classifyRegime, type BinSuggestionConfig } from "../../src/strategy/bins.js";

const cfg: BinSuggestionConfig = {
  minBins: 35,
  maxBins: 69,
  volatilitySaturation: 5,
};

test("unusable volatility (0/NaN/negative) fails safe to minBins sol-side", () => {
  for (const vol of [0, NaN, -1, Infinity]) {
    const s = suggestBins({ volatility: vol, binStep: 100, side: "sol", priceChangePct: 0 }, cfg);
    // Ranging regime + balanced → ~50/50 split of minBins (35)
    expect(s.binsBelow + s.binsAbove).toBeLessThanOrEqual(36); // round(35*0.5)*2 = 36
    expect(s.binsBelow + s.binsAbove).toBeGreaterThanOrEqual(34);
    expect(s.basis).toMatch(/unusable/i);
  }
});

test("volatility at saturation reaches maxBins", () => {
  const s = suggestBins({ volatility: 5, binStep: 100, side: "sol", priceChangePct: 0 }, cfg);
  // Ranging → balanced → round(69*0.5)*2 = 35+35 = 70 (rounding overflow)
  expect(s.binsBelow + s.binsAbove).toBeGreaterThanOrEqual(69);
});

test("volatility above saturation clamps to maxBins", () => {
  const s = suggestBins({ volatility: 8, binStep: 100, side: "sol", priceChangePct: 0 }, cfg);
  expect(s.binsBelow + s.binsAbove).toBeGreaterThanOrEqual(69);
});

test("half-saturation volatility lands near the midpoint", () => {
  // vol=2.5 → t=0.5 → 35 + 0.5*(69-35) = 52 total bins
  const s = suggestBins({ volatility: 2.5, binStep: 100, side: "sol", priceChangePct: 0 }, cfg);
  expect(s.binsBelow + s.binsAbove).toBe(52); // total = 52 (split 50/50 for ranging)
});

test("token-side mirrors: binsBelow forced 0, binsAbove filled", () => {
  const s = suggestBins({ volatility: 4, binStep: 80, side: "token", priceChangePct: 0 }, cfg);
  expect(s.binsBelow).toBe(0);
  expect(s.binsAbove).toBeGreaterThan(35);
});

test("sol-side can suggest bins above the active bin", () => {
  const s = suggestBins({ volatility: 9, binStep: 25, side: "sol", priceChangePct: 0 }, cfg);
  // For ranging regime (priceChangePct = 0), SOL-side now splits 50/50
  expect(s.binsAbove).toBeGreaterThan(0);
  expect(s.binsBelow).toBeGreaterThan(0);
});

test("coverage signs: sol negative lowerPct / positive upperPct; token the reverse", () => {
  const sol = suggestBins({ volatility: 3, binStep: 100, side: "sol", priceChangePct: 0 }, cfg);
  expect(sol.lowerPct).toBeLessThan(0); // negative for below
  expect(sol.upperPct).toBeGreaterThan(0); // positive for above
  expect(sol.coveragePct).toBeCloseTo(Math.abs(sol.lowerPct) + sol.upperPct);

  const tok = suggestBins({ volatility: 3, binStep: 100, side: "token", priceChangePct: 0 }, cfg);
  expect(tok.upperPct).toBeGreaterThan(0);
  expect(tok.lowerPct).toBe(0);
  expect(tok.coveragePct).toBeCloseTo(tok.upperPct);
});

test("custom config overrides min/max/saturation", () => {
  const custom: BinSuggestionConfig = { minBins: 20, maxBins: 40, volatilitySaturation: 3 };
  // vol = sat → maxBins total (40)
  const s = suggestBins({ volatility: 3, binStep: 50, side: "sol", priceChangePct: 0 }, custom);
  expect(s.binsBelow + s.binsAbove).toBe(40);
  // vol = 0 → minBins total (20)
  const s2 = suggestBins({ volatility: 0, binStep: 50, side: "sol", priceChangePct: 0 }, custom);
  expect(s2.binsBelow + s2.binsAbove).toBe(20);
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

// ---- Hybrid bins tests ----

test("classifyRegime: trending-up for +5% or higher 24h change", () => {
  expect(classifyRegime(10)).toBe("trending-up");
  expect(classifyRegime(5)).toBe("trending-up");
  expect(classifyRegime(6)).toBe("trending-up");
});

test("classifyRegime: dumping for -5% or lower 24h change", () => {
  expect(classifyRegime(-10)).toBe("dumping");
  expect(classifyRegime(-5)).toBe("dumping");
  expect(classifyRegime(-6)).toBe("dumping");
});

test("classifyRegime: ranging for small changes", () => {
  expect(classifyRegime(0)).toBe("ranging");
  expect(classifyRegime(2)).toBe("ranging");
  expect(classifyRegime(-2)).toBe("ranging");
  expect(classifyRegime(4)).toBe("ranging");
  expect(classifyRegime(-4)).toBe("ranging");
});

test("classifyRegime: uses priceTrend array when available", () => {
  // Trending-up pattern: [70, 80, 90, 100] (oldest-first, prices going up)
  expect(classifyRegime(2, [70, 80, 90, 100])).toBe("trending-up");
  // Dumping pattern: [100, 90, 80, 70] (oldest-first, prices going down)
  expect(classifyRegime(-2, [100, 90, 80, 70])).toBe("dumping");
});

test("hybrid bins: trending-up regime adds alternatives field", () => {
  const s = suggestBins({ volatility: 3.5, binStep: 100, side: "sol", priceChangePct: 15 }, cfg);

  // Should have regime field
  expect(s.regime).toBe("trending-up");

  // Should have alternatives
  expect(s.alternatives).toBeDefined();
  expect(s.alternatives.conservative).toBeDefined();
  expect(s.alternatives.momentum).toBeDefined();
  expect(s.alternatives.balanced).toBeDefined();

  // recommendation field removed — LLM picks from alternatives
  // Alternative options exist with different distributions
  expect(s.alternatives.momentum.binsAbove).toBeGreaterThan(s.alternatives.conservative.binsAbove);
  expect(s.alternatives.conservative.binsBelow).toBeGreaterThan(s.alternatives.momentum.binsBelow);
});

test("hybrid bins: dumping regime recommends conservative", () => {
  const s = suggestBins({ volatility: 3.5, binStep: 100, side: "sol", priceChangePct: -15 }, cfg);

  expect(s.regime).toBe("dumping");
  // recommendation removed — LLM picks from alternatives
  expect(s.alternatives.conservative.binsBelow).toBeGreaterThan(s.alternatives.conservative.binsAbove);
});

test("hybrid bins: ranging regime recommends balanced", () => {
  const s = suggestBins({ volatility: 3.5, binStep: 100, side: "sol", priceChangePct: 0 }, cfg);

  expect(s.regime).toBe("ranging");
  // recommendation removed — LLM picks from alternatives
  expect(s.alternatives.balanced.binsBelow).toBe(s.alternatives.balanced.binsAbove);
});

test("hybrid bins: SOL-side alternatives have different bin distributions", () => {
  const s = suggestBins({ volatility: 3.5, binStep: 100, side: "sol", priceChangePct: 15 }, cfg);

  // SOL-side trending-up: alternatives should have different distributions
  expect(s.regime).toBe("trending-up");
  // recommendation removed — LLM picks from alternatives

  // Momentum should have more binsAbove than conservative
  expect(s.alternatives.momentum.binsAbove).toBeGreaterThan(s.alternatives.conservative.binsAbove);
  // Conservative should have more binsBelow than momentum
  expect(s.alternatives.conservative.binsBelow).toBeGreaterThan(s.alternatives.momentum.binsBelow);
});

test("hybrid bins: conservative option has more binsBelow for dumping", () => {
  const s = suggestBins({ volatility: 3.5, binStep: 100, side: "sol", priceChangePct: -15 }, cfg);

  // Conservative should have more binsBelow for dump scenario
  expect(s.alternatives.conservative.binsBelow).toBeGreaterThan(s.alternatives.conservative.binsAbove);
});

test("hybrid bins: alternatives contain reason field", () => {
  const s = suggestBins({ volatility: 3.5, binStep: 100, side: "sol", priceChangePct: 15 }, cfg);

  expect(s.alternatives.conservative.reason).toBeTruthy();
  expect(s.alternatives.momentum.reason).toBeTruthy();
  expect(s.alternatives.balanced.reason).toBeTruthy();
});

test("hybrid bins: basis string includes regime info", () => {
  const s = suggestBins({ volatility: 3.5, binStep: 100, side: "sol", priceChangePct: 15 }, cfg);

  expect(s.basis).toMatch(/regime=trending-up/);
  expect(s.basis).toMatch(/vol=3.5/);
});

test("hybrid bins: token-side ignores binsBelow in alternatives", () => {
  const s = suggestBins({ volatility: 3.5, binStep: 100, side: "token", priceChangePct: 15 }, cfg);

  // Token-side: all alternatives should have binsBelow = 0
  expect(s.alternatives.conservative.binsBelow).toBe(0);
  expect(s.alternatives.momentum.binsBelow).toBe(0);
  expect(s.alternatives.balanced.binsBelow).toBe(0);

  // binsAbove should be set
  expect(s.alternatives.conservative.binsAbove).toBeGreaterThan(0);
});
