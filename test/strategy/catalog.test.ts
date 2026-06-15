import { expect, test } from "vitest";
import { STRATEGIES } from "../../src/strategy/catalog.js";

test("catalog has the six named strategies", () => {
  const ids = STRATEGIES.map((s) => s.id).sort();
  expect(ids).toEqual(["bid_ask_flip", "retrace_bid_ask", "spot_on_dump", "spot_wide", "tight_range_spot", "token_side"]);
});

test("executableNow is false exactly for token_side and bid_ask_flip", () => {
  const notExecutable = STRATEGIES.filter((s) => !s.executableNow).map((s) => s.id).sort();
  expect(notExecutable).toEqual(["bid_ask_flip", "token_side"]);
});

test("every strategy has required fields", () => {
  for (const s of STRATEGIES) {
    expect(s.id.length).toBeGreaterThan(0);
    expect(s.stages.length).toBeGreaterThan(0);
    expect(["sol", "token", "sol_to_token"]).toContain(s.side);
    expect(["spot", "bid_ask", "curve"]).toContain(s.strategyType);
    expect(typeof s.range.binsBelow).toBe("number");
    expect(typeof s.range.binsAbove).toBe("number");
    expect(Array.isArray(s.entrySignals)).toBe(true);
    expect(s.riskNote.length).toBeGreaterThan(0);
  }
});

test("bid_ask_flip is the only managed strategy", () => {
  expect(STRATEGIES.filter((s) => s.managed).map((s) => s.id)).toEqual(["bid_ask_flip"]);
});
