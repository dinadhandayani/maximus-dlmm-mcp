import { expect, test } from "vitest";
import { rejectReason } from "../../src/screening/filters.js";
import { DEFAULT_SCREENING_CONFIG, type ScreenPool, type Exclusions } from "../../src/screening/types.js";

const cfg = DEFAULT_SCREENING_CONFIG;

const ok: ScreenPool = {
  poolAddress: "PoolA", name: "X-SOL", tvl: 50000, activeTvl: 25000, volume: 20000, feeActiveTvlRatio: 0.1,
  volatility: 0.2, binStep: 100, baseMint: "MintX", baseSymbol: "X",
  quoteMint: "So11111111111111111111111111111111111111112", quoteSymbol: "SOL", baseOrganic: 80,
  quoteOrganic: 90, mcap: 500000, holders: 1000, launchpad: "pump.fun", dev: "DevA",
  createdAt: 1_000_000, hasCriticalWarnings: false, hasHighSupplyConcentration: false,
  hasHighSingleOwnership: false, quoteHasCriticalWarnings: false, poolType: "dlmm",
  priceChangePct: 0, priceTrend: null, swapCount: 200, uniqueTraders: 100,
};

const noEx: Exclusions = {
  now: 2_000_000, occupiedPools: new Set(), occupiedMints: new Set(), cooldownMints: new Set(),
  watchlistPools: new Set(), isBlacklisted: () => false, isBlocklisted: () => false,
};

test("a clean pool passes (null reason)", () => {
  expect(rejectReason(ok, cfg, noEx)).toBeNull();
});

test("safety flags reject", () => {
  expect(rejectReason({ ...ok, hasCriticalWarnings: true }, cfg, noEx)).toMatch(/critical/i);
  expect(rejectReason({ ...ok, hasHighSupplyConcentration: true }, cfg, noEx)).toMatch(/concentration/i);
  expect(rejectReason({ ...ok, hasHighSingleOwnership: true }, cfg, noEx)).toMatch(/ownership/i);
  expect(rejectReason({ ...ok, quoteHasCriticalWarnings: true }, cfg, noEx)).toMatch(/quote/i);
  expect(rejectReason({ ...ok, poolType: "amm" }, cfg, noEx)).toMatch(/dlmm/i);
});

test("numeric range filters reject out-of-range", () => {
  expect(rejectReason({ ...ok, mcap: 1000 }, cfg, noEx)).toMatch(/mcap/i);
  expect(rejectReason({ ...ok, mcap: 99_000_000 }, cfg, noEx)).toMatch(/mcap/i);
  expect(rejectReason({ ...ok, holders: 10 }, cfg, noEx)).toMatch(/holders/i);
  expect(rejectReason({ ...ok, volume: 10 }, cfg, noEx)).toMatch(/volume/i);
  expect(rejectReason({ ...ok, tvl: 100 }, cfg, noEx)).toMatch(/tvl/i);
  expect(rejectReason({ ...ok, tvl: 999_999 }, cfg, noEx)).toMatch(/tvl/i);
  expect(rejectReason({ ...ok, binStep: 10 }, cfg, noEx)).toMatch(/bin/i);
  expect(rejectReason({ ...ok, binStep: 999 }, cfg, noEx)).toMatch(/bin/i);
  expect(rejectReason({ ...ok, feeActiveTvlRatio: 0.001 }, cfg, noEx)).toMatch(/fee/i);
  expect(rejectReason({ ...ok, volatility: 0 }, cfg, noEx)).toMatch(/volatil/i);
  expect(rejectReason({ ...ok, volatility: cfg.maxVolatility + 1 }, cfg, noEx)).toMatch(/maxVolatility/i);
  expect(rejectReason({ ...ok, baseOrganic: 10 }, cfg, noEx)).toMatch(/organic/i);
  expect(rejectReason({ ...ok, quoteOrganic: 10 }, cfg, noEx)).toMatch(/organic/i);
});

test("trade activity filters reject thin/quiet pools", () => {
  expect(rejectReason({ ...ok, swapCount: 5 }, cfg, noEx)).toMatch(/swaps/i);
  expect(rejectReason({ ...ok, uniqueTraders: 3 }, cfg, noEx)).toMatch(/traders/i);
  expect(rejectReason({ ...ok, swapCount: 200, uniqueTraders: 100 }, cfg, noEx)).toBeNull();
});

test("blocked launchpad rejects", () => {
  const c = { ...cfg, blockedLaunchpads: ["pump.fun"] };
  expect(rejectReason(ok, c, noEx)).toMatch(/launchpad/i);
});

test("token age filters", () => {
  const cMin = { ...cfg, minTokenAgeHours: 1 };
  expect(rejectReason({ ...ok, createdAt: 2_000_000 - 1000 }, cMin, noEx)).toMatch(/age/i);
  expect(rejectReason({ ...ok, createdAt: 2_000_000 - 2 * 3_600_000 }, cMin, noEx)).toBeNull();
});

test("exclusions reject", () => {
  expect(rejectReason(ok, cfg, { ...noEx, occupiedPools: new Set(["PoolA"]) })).toMatch(/position/i);
  expect(rejectReason(ok, cfg, { ...noEx, occupiedMints: new Set(["MintX"]) })).toMatch(/holding/i);
  expect(rejectReason(ok, cfg, { ...noEx, cooldownMints: new Set(["MintX"]) })).toMatch(/cooldown/i);
  expect(rejectReason(ok, cfg, { ...noEx, watchlistPools: new Set(["PoolA"]) })).toMatch(/watchlist/i);
  expect(rejectReason(ok, cfg, { ...noEx, isBlacklisted: (m) => m === "MintX" })).toMatch(/blacklist/i);
  expect(rejectReason(ok, cfg, { ...noEx, isBlocklisted: (d) => d === "DevA" })).toMatch(/block/i);
});
