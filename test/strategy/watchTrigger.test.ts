import { describe, expect, test } from "vitest";
import { evalWatchTrigger } from "../../src/strategy/watchTrigger.js";

describe("evalWatchTrigger", () => {
  test("fires when current 24h volume reaches the trigger", () => {
    const r = evalWatchTrigger(60_000, 50_000);
    expect(r.triggered).toBe(true);
    expect(r.reason).toContain("≥");
  });

  test("fires exactly at the threshold (inclusive)", () => {
    expect(evalWatchTrigger(50_000, 50_000).triggered).toBe(true);
  });

  test("does not fire below the trigger", () => {
    const r = evalWatchTrigger(2_000, 50_000);
    expect(r.triggered).toBe(false);
    expect(r.reason).toContain("<");
  });

  test("fail-safe: NaN/Infinity volume never fires", () => {
    expect(evalWatchTrigger(NaN, 50_000).triggered).toBe(false);
    expect(evalWatchTrigger(Infinity, 50_000).triggered).toBe(false);
    expect(evalWatchTrigger(NaN, 50_000).reason).toContain("invalid");
  });

  test("fail-safe: non-positive or non-finite trigger never fires", () => {
    expect(evalWatchTrigger(100_000, 0).triggered).toBe(false);
    expect(evalWatchTrigger(100_000, -5).triggered).toBe(false);
    expect(evalWatchTrigger(100_000, NaN).triggered).toBe(false);
  });
});
