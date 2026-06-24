import { expect, test } from "vitest";
import { scoreCandidate } from "../../src/screening/scoring.js";
import type { ScreenPool } from "../../src/screening/types.js";

const base: ScreenPool = {
  poolAddress: "P", name: "X-SOL", tvl: 50000, volume: 20000, feeActiveTvlRatio: 0.1,
  volatility: 0.2, binStep: 100, baseMint: "M", baseSymbol: "X",
  quoteMint: "So11111111111111111111111111111111111111112", quoteSymbol: "SOL", baseOrganic: 80,
  quoteOrganic: 90, mcap: 500000, holders: 1000, launchpad: null, dev: null,
  createdAt: null, hasCriticalWarnings: false, hasHighSupplyConcentration: false,
  hasHighSingleOwnership: false, quoteHasCriticalWarnings: false, poolType: "dlmm",
  priceChangePct: 0, priceTrend: null, swapCount: 0, uniqueTraders: 0,
};

test("scoring formula: feeTvl*1000 + organic*10 + volume/100 + holders/100", () => {
  expect(scoreCandidate(base)).toBeCloseTo(1110);
});

test("higher fee/tvl ranks higher", () => {
  const a = scoreCandidate({ ...base, feeActiveTvlRatio: 0.2 });
  const b = scoreCandidate({ ...base, feeActiveTvlRatio: 0.1 });
  expect(a).toBeGreaterThan(b);
});
