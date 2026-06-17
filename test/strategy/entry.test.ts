import { describe, expect, test } from "vitest";
import { entryGate, type EntryGateConfig } from "../../src/strategy/entry.js";

const CFG: EntryGateConfig = { minEntryVol24hUsd: 50_000, minEntryDailyYieldPct: 1.0 };

describe("entryGate", () => {
  test("dead pool fails on the volume floor regardless of headline yield", () => {
    // tiny pool, tiny position -> diluted yield looks huge, but it is untradeable
    const r = entryGate(
      { vol24hUsd: 5_000, feePerDayUsd: 500, poolTvlUsd: 2_000, positionUsd: 50 },
      CFG,
    );
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("too thin");
  });

  test("thin-but-alive pool + small position passes (low dilution)", () => {
    // $80k/24h vol clears the floor; $200 position barely dilutes a $30k pool
    const r = entryGate(
      { vol24hUsd: 80_000, feePerDayUsd: 600, poolTvlUsd: 30_000, positionUsd: 200 },
      CFG,
    );
    expect(r.ok).toBe(true);
    // 600 / (30_000 + 200) ≈ 1.99%/day
    expect(r.dilutedDailyYieldPct).toBeCloseTo(1.987, 2);
  });

  test("same pool + large position is rejected: position dilutes the yield", () => {
    const small = entryGate(
      { vol24hUsd: 80_000, feePerDayUsd: 600, poolTvlUsd: 30_000, positionUsd: 200 },
      CFG,
    );
    const large = entryGate(
      { vol24hUsd: 80_000, feePerDayUsd: 600, poolTvlUsd: 30_000, positionUsd: 60_000 },
      CFG,
    );
    expect(small.ok).toBe(true);
    expect(large.ok).toBe(false);
    expect(large.reason).toContain("yield too low");
    expect(large.dilutedDailyYieldPct).toBeLessThan(small.dilutedDailyYieldPct);
  });

  test("deep healthy pool passes", () => {
    const r = entryGate(
      { vol24hUsd: 2_000_000, feePerDayUsd: 8_000, poolTvlUsd: 300_000, positionUsd: 5_000 },
      CFG,
    );
    expect(r.ok).toBe(true);
  });

  test("fail-safe: NaN / Infinity / missing rejects, never silent pass", () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const r = entryGate(
        { vol24hUsd: bad, feePerDayUsd: 8_000, poolTvlUsd: 300_000, positionUsd: 5_000 },
        CFG,
      );
      expect(r.ok).toBe(false);
      expect(r.reason).toContain("invalid");
    }
  });

  test("fail-safe: non-positive position and negative TVL reject", () => {
    expect(
      entryGate({ vol24hUsd: 1e6, feePerDayUsd: 8_000, poolTvlUsd: 3e5, positionUsd: 0 }, CFG).ok,
    ).toBe(false);
    expect(
      entryGate({ vol24hUsd: 1e6, feePerDayUsd: 8_000, poolTvlUsd: -1, positionUsd: 100 }, CFG).ok,
    ).toBe(false);
  });

  test("Meepcat-shaped numbers are rejected (young thin pool)", () => {
    // ~$608/5m ≈ $175k/24h if sustained, but it was a brief parabola on a ~$10k pool
    const r = entryGate(
      { vol24hUsd: 30_000, feePerDayUsd: 120, poolTvlUsd: 10_000, positionUsd: 130 },
      CFG,
    );
    expect(r.ok).toBe(false);
  });
});
