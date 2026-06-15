import { expect, test } from "vitest";
import { DEFAULT_SCREENING_CONFIG } from "../../src/screening/types.js";

test("DEFAULT_SCREENING_CONFIG has the ported defaults", () => {
  expect(DEFAULT_SCREENING_CONFIG.minTvl).toBe(10_000);
  expect(DEFAULT_SCREENING_CONFIG.maxTvl).toBe(150_000);
  expect(DEFAULT_SCREENING_CONFIG.minFeeActiveTvlRatio).toBe(0.05);
  expect(DEFAULT_SCREENING_CONFIG.minOrganic).toBe(60);
  expect(DEFAULT_SCREENING_CONFIG.minBinStep).toBe(80);
  expect(DEFAULT_SCREENING_CONFIG.maxBinStep).toBe(125);
  expect(DEFAULT_SCREENING_CONFIG.timeframe).toBe("5m");
});
