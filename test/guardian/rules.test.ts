import { expect, test } from "vitest";
import { evaluateRules, deriveCooldown } from "../../src/guardian/rules.js";
import type { PositionState, RuleConfig, CooldownConfig } from "../../src/guardian/types.js";

const cfg: RuleConfig = {
  slPct: -20,
  takeProfitPct: 0, // disabled by default
  trailingDropPct: 7,
  trailingActivationPct: 0, // arm trailing at any positive peak (legacy behavior)
  trailingMinExitPct: 0, // never realize a loss via trailing
  oorWaitMinutes: 30,
  oorAllQuoteWaitMinutes: 30,
  oorAllBaseWaitMinutes: 180, // longer wait for all-base (chasing dumps is worse)
  lowYieldThreshold: 0.05,
  lowYieldGraceMinutes: 60,
};

// A healthy position that triggers nothing.
const healthy: PositionState = {
  pnlPct: 3,
  peakPnlPct: 5,
  inRange: true,
  minutesOutOfRange: 0,
  feePerTvl24h: 0.2,
  minutesOpen: 120,
  quoteFrac: 0.5, // mixed inventory by default (not all-quote)
  oorDirection: "none",
};

test("STAY when no rule fires", () => {
  const d = evaluateRules(healthy, cfg);
  expect(d.action).toBe("STAY");
  expect(d.rule).toBeNull();
});

test("STOP_LOSS fires at and below threshold (closes)", () => {
  expect(evaluateRules({ ...healthy, pnlPct: -20 }, cfg).rule).toBe("STOP_LOSS");
  expect(evaluateRules({ ...healthy, pnlPct: -25 }, cfg).action).toBe("CLOSE");
  expect(evaluateRules({ ...healthy, pnlPct: -19.9 }, cfg).rule).not.toBe("STOP_LOSS");
});

test("TAKE_PROFIT fires when pnl reaches the hard target (closes)", () => {
  const tp = { ...cfg, takeProfitPct: 10 };
  expect(evaluateRules({ ...healthy, pnlPct: 10, peakPnlPct: 10 }, tp).rule).toBe("TAKE_PROFIT");
  expect(evaluateRules({ ...healthy, pnlPct: 12, peakPnlPct: 12 }, tp).action).toBe("CLOSE");
});

test("TAKE_PROFIT does NOT fire below the target", () => {
  const tp = { ...cfg, takeProfitPct: 10 };
  expect(evaluateRules({ ...healthy, pnlPct: 9.9, peakPnlPct: 9.9 }, tp).rule).not.toBe("TAKE_PROFIT");
});

test("TAKE_PROFIT is disabled when takeProfitPct <= 0", () => {
  const d = evaluateRules({ ...healthy, pnlPct: 50, peakPnlPct: 50 }, cfg); // takeProfitPct 0
  expect(d.rule).not.toBe("TAKE_PROFIT");
});

test("priority: TAKE_PROFIT beats TRAILING_TP", () => {
  const tp = { ...cfg, takeProfitPct: 10 };
  // pnl 10 hits TP; also dropped 10 from peak 20 (>= trailing 7)
  const d = evaluateRules({ ...healthy, pnlPct: 10, peakPnlPct: 20 }, tp);
  expect(d.rule).toBe("TAKE_PROFIT");
});

test("priority: STOP_LOSS beats TAKE_PROFIT", () => {
  // both armed, opposite signs cannot co-trigger; assert ordering holds with disabled tp irrelevant
  const tp = { ...cfg, takeProfitPct: 10 };
  const d = evaluateRules({ ...healthy, pnlPct: -25, peakPnlPct: 30 }, tp);
  expect(d.rule).toBe("STOP_LOSS");
});

test("trailing does NOT arm until peak reaches trailingActivationPct", () => {
  const c = { ...cfg, trailingActivationPct: 10 };
  // peak 8 < activation 10: trailing must not fire even though drop (8 - 0 = 8) >= 7
  const d = evaluateRules({ ...healthy, peakPnlPct: 8, pnlPct: 0 }, c);
  expect(d.rule).not.toBe("TRAILING_TP");
  expect(d.action).toBe("STAY");
});

test("trailing arms once peak reaches trailingActivationPct and drop met", () => {
  const c = { ...cfg, trailingActivationPct: 10 };
  const d = evaluateRules({ ...healthy, peakPnlPct: 12, pnlPct: 5 }, c); // peak>=10, drop 7
  expect(d.rule).toBe("TRAILING_TP");
  expect(d.action).toBe("CLOSE");
});

test("TRAILING_TP fires when drop from a positive peak >= threshold", () => {
  const d = evaluateRules({ ...healthy, peakPnlPct: 15, pnlPct: 8 }, cfg); // drop 7
  expect(d.rule).toBe("TRAILING_TP");
  expect(d.action).toBe("CLOSE");
});

test("TRAILING_TP does NOT fire when peak was never positive", () => {
  const d = evaluateRules({ ...healthy, peakPnlPct: 0, pnlPct: -7 }, cfg);
  expect(d.rule).not.toBe("TRAILING_TP");
});

test("TRAILING_TP does NOT fire for a small drop", () => {
  const d = evaluateRules({ ...healthy, peakPnlPct: 10, pnlPct: 5 }, cfg); // drop 5 < 7
  expect(d.action).toBe("STAY");
});

test("OUT_OF_RANGE rebalances after the wait elapses", () => {
  const d = evaluateRules({ ...healthy, inRange: false, minutesOutOfRange: 30 }, cfg);
  expect(d.rule).toBe("OUT_OF_RANGE");
  expect(d.action).toBe("REBALANCE");
});

test("OUT_OF_RANGE does NOT fire before the wait elapses", () => {
  const d = evaluateRules({ ...healthy, inRange: false, minutesOutOfRange: 29 }, cfg);
  expect(d.action).toBe("STAY");
});

test("LOW_YIELD closes after grace period when yield below threshold", () => {
  const d = evaluateRules({ ...healthy, feePerTvl24h: 0.01, minutesOpen: 60 }, cfg);
  expect(d.rule).toBe("LOW_YIELD");
  expect(d.action).toBe("CLOSE");
});

test("LOW_YIELD does NOT fire during grace period", () => {
  const d = evaluateRules({ ...healthy, feePerTvl24h: 0.01, minutesOpen: 59 }, cfg);
  expect(d.action).toBe("STAY");
});

test("priority: STOP_LOSS beats TRAILING_TP", () => {
  const d = evaluateRules({ ...healthy, pnlPct: -20, peakPnlPct: 30 }, cfg);
  expect(d.rule).toBe("STOP_LOSS");
});

test("priority: TRAILING_TP beats OUT_OF_RANGE", () => {
  const d = evaluateRules(
    { ...healthy, peakPnlPct: 20, pnlPct: 10, inRange: false, minutesOutOfRange: 60 },
    cfg,
  );
  expect(d.rule).toBe("TRAILING_TP");
});

test("priority: OUT_OF_RANGE beats LOW_YIELD", () => {
  const d = evaluateRules(
    { ...healthy, inRange: false, minutesOutOfRange: 40, feePerTvl24h: 0.0, minutesOpen: 200, oorDirection: "below" },
    cfg,
  );
  expect(d.rule).toBe("OUT_OF_RANGE");
  expect(d.action).toBe("REBALANCE");
});

test("OOR_ALL_QUOTE closes (not rebalance) when pumped past upper bin", () => {
  // activeBin > upperBin → mathematically all-quote (SOL)
  const d = evaluateRules({ ...healthy, inRange: false, minutesOutOfRange: 30, oorDirection: "above" }, cfg);
  expect(d.rule).toBe("OOR_ALL_QUOTE");
  expect(d.action).toBe("CLOSE");
});

test("OOR_ALL_BASE closes (not rebalance) when dumped past lower bin for long enough", () => {
  // activeBin < lowerBin → mathematically all-base (token). Takes 180m before closing.
  const d = evaluateRules({ ...healthy, inRange: false, minutesOutOfRange: 180, oorDirection: "below" }, cfg);
  expect(d.rule).toBe("OOR_ALL_BASE");
  expect(d.action).toBe("CLOSE");
});

test("OUT_OF_RANGE rebalances (not closes) when dumped but before all-base threshold", () => {
  // Dumped past lower bin at 30m → rebalance, not close yet (OOR_ALL_BASE needs 180m)
  const d = evaluateRules({ ...healthy, inRange: false, minutesOutOfRange: 30, oorDirection: "below" }, cfg);
  expect(d.rule).toBe("OUT_OF_RANGE");
  expect(d.action).toBe("REBALANCE");
});

test("OOR_ALL_BASE does NOT fire before the wait elapses", () => {
  const d = evaluateRules({ ...healthy, inRange: false, minutesOutOfRange: 29, oorDirection: "below" }, cfg);
  expect(d.rule).not.toBe("OOR_ALL_BASE");
  expect(d.action).toBe("STAY");
});

test("OOR_ALL_BASE is skipped when skipOor is set (token-side positions)", () => {
  const d = evaluateRules({ ...healthy, inRange: false, minutesOutOfRange: 60, oorDirection: "below", skipOor: true }, cfg);
  expect(d.rule).not.toBe("OOR_ALL_BASE");
  expect(d.action).toBe("STAY");
});

test("priority: STOP_LOSS beats OOR_ALL_BASE", () => {
  const d = evaluateRules({ ...healthy, pnlPct: -25, inRange: false, minutesOutOfRange: 60, quoteFrac: 0 }, cfg);
  expect(d.rule).toBe("STOP_LOSS");
});

test("OOR_ALL_QUOTE does NOT fire while in range", () => {
  const d = evaluateRules({ ...healthy, inRange: true, minutesOutOfRange: 0, quoteFrac: 1 }, cfg);
  expect(d.rule).not.toBe("OOR_ALL_QUOTE");
  expect(d.action).toBe("STAY");
});

test("OOR_ALL_QUOTE does NOT fire before the wait elapses", () => {
  const d = evaluateRules({ ...healthy, inRange: false, minutesOutOfRange: 29, quoteFrac: 1 }, cfg);
  expect(d.rule).not.toBe("OOR_ALL_QUOTE");
  expect(d.action).toBe("STAY");
});

test("OOR_ALL_QUOTE is skipped when skipOor is set (token-side positions)", () => {
  const d = evaluateRules({ ...healthy, inRange: false, minutesOutOfRange: 60, quoteFrac: 1, skipOor: true }, cfg);
  expect(d.rule).not.toBe("OOR_ALL_QUOTE");
  expect(d.action).toBe("STAY");
});

test("priority: STOP_LOSS beats OOR_ALL_QUOTE", () => {
  const d = evaluateRules({ ...healthy, pnlPct: -25, inRange: false, minutesOutOfRange: 60, quoteFrac: 1 }, cfg);
  expect(d.rule).toBe("STOP_LOSS");
});

test("decision carries reason and metrics", () => {
  const d = evaluateRules({ ...healthy, pnlPct: -30 }, cfg);
  expect(d.reason.length).toBeGreaterThan(0);
  expect(d.metrics.pnlPct).toBe(-30);
});

const cdCfg: CooldownConfig = {
  lowYieldCooldownMs: 4 * 60 * 60 * 1000,
  repeatOorCooldownMs: 12 * 60 * 60 * 1000,
  stopLossCooldownMs: 6 * 60 * 60 * 1000,
  takeProfitCooldownMs: 3 * 60 * 60 * 1000,
  defaultCloseCooldownMs: 3 * 60 * 60 * 1000,
};

test("LOW_YIELD yields a low_yield cooldown", () => {
  const cd = deriveCooldown("LOW_YIELD", { priorOorEvents: 0 }, cdCfg);
  expect(cd).toEqual({ ms: cdCfg.lowYieldCooldownMs, reason: "low_yield" });
});

test("OUT_OF_RANGE imposes no cooldown for the first two events", () => {
  expect(deriveCooldown("OUT_OF_RANGE", { priorOorEvents: 0 }, cdCfg)).toBeNull();
  expect(deriveCooldown("OUT_OF_RANGE", { priorOorEvents: 1 }, cdCfg)).toBeNull();
});

test("OUT_OF_RANGE imposes repeat_oor cooldown on the third event", () => {
  const cd = deriveCooldown("OUT_OF_RANGE", { priorOorEvents: 2 }, cdCfg);
  expect(cd).toEqual({ ms: cdCfg.repeatOorCooldownMs, reason: "repeat_oor" });
});

test("STOP_LOSS yields stop_loss cooldown", () => {
  const cd = deriveCooldown("STOP_LOSS", { priorOorEvents: 5 }, cdCfg);
  expect(cd).toEqual({ ms: cdCfg.stopLossCooldownMs, reason: "stop_loss" });
});

test("TAKE_PROFIT yields take_profit cooldown", () => {
  const cd = deriveCooldown("TAKE_PROFIT", { priorOorEvents: 5 }, cdCfg);
  expect(cd).toEqual({ ms: cdCfg.takeProfitCooldownMs, reason: "take_profit" });
});

test("TRAILING_TP yields take_profit cooldown", () => {
  const cd = deriveCooldown("TRAILING_TP", { priorOorEvents: 5 }, cdCfg);
  expect(cd).toEqual({ ms: cdCfg.takeProfitCooldownMs, reason: "take_profit" });
});

test("OOR_ALL_QUOTE yields oor_close cooldown", () => {
  const cd = deriveCooldown("OOR_ALL_QUOTE", { priorOorEvents: 5 }, cdCfg);
  expect(cd).toEqual({ ms: cdCfg.defaultCloseCooldownMs, reason: "oor_close" });
});

test("OOR_ALL_BASE yields oor_close cooldown", () => {
  const cd = deriveCooldown("OOR_ALL_BASE", { priorOorEvents: 5 }, cdCfg);
  expect(cd).toEqual({ ms: cdCfg.defaultCloseCooldownMs, reason: "oor_close" });
});

test("non-finite pnlPct does not silently report a clean STAY", () => {
  const d = evaluateRules({ ...healthy, pnlPct: NaN }, cfg);
  expect(d.metrics.invalid).toBe(true);
  expect(d.reason).not.toBe("all rules pass");
  expect(d.rule).toBeNull();
});

test("non-finite feePerTvl24h is flagged invalid, not a clean STAY", () => {
  const d = evaluateRules({ ...healthy, feePerTvl24h: NaN, minutesOpen: 200 }, cfg);
  expect(d.metrics.invalid).toBe(true);
});

test("Infinity input is handled deterministically without throwing", () => {
  expect(() => evaluateRules({ ...healthy, feePerTvl24h: Infinity }, cfg)).not.toThrow();
  expect(evaluateRules({ ...healthy, pnlPct: Infinity }, cfg).metrics.invalid).toBe(true);
});

test("LOW_YIELD does NOT fire exactly at threshold (exclusive <)", () => {
  expect(evaluateRules({ ...healthy, feePerTvl24h: 0.05, minutesOpen: 200 }, cfg).action).toBe("STAY");
});

test("OUT_OF_RANGE is skipped when skipOor is set (token-side positions)", () => {
  const oor = { ...healthy, inRange: false, minutesOutOfRange: 60, skipOor: true };
  const d = evaluateRules(oor, cfg);
  expect(d.rule).not.toBe("OUT_OF_RANGE");
  expect(d.action).toBe("STAY");
});

test("STOP_LOSS still fires for a skipOor position", () => {
  const d = evaluateRules({ ...healthy, pnlPct: -25, skipOor: true }, cfg);
  expect(d.rule).toBe("STOP_LOSS");
});

test("TRAILING_TP does not fire below the profit floor (default 0)", () => {
  // peak +6, now -5: drop 11 >= 3, but pnl -5 < floor 0 -> no trailing close
  const c = { ...cfg, trailingDropPct: 3, trailingMinExitPct: 0 };
  const d = evaluateRules({ ...healthy, peakPnlPct: 6, pnlPct: -5 }, c);
  expect(d.rule).not.toBe("TRAILING_TP");
  expect(d.action).toBe("STAY"); // slPct -20 not breached; nothing else fires
});

test("TRAILING_TP fires when still at or above the profit floor", () => {
  // peak +6, now +2: drop 4 >= 3, pnl +2 >= floor 0 -> close
  const c = { ...cfg, trailingDropPct: 3, trailingMinExitPct: 0 };
  const d = evaluateRules({ ...healthy, peakPnlPct: 6, pnlPct: 2 }, c);
  expect(d.rule).toBe("TRAILING_TP");
  expect(d.action).toBe("CLOSE");
});

test("trailingMinExitPct uses a >= boundary", () => {
  const c = { ...cfg, trailingDropPct: 3, trailingMinExitPct: 1 };
  expect(evaluateRules({ ...healthy, peakPnlPct: 6, pnlPct: 1 }, c).rule).toBe("TRAILING_TP"); // exactly floor -> fires
  expect(evaluateRules({ ...healthy, peakPnlPct: 6, pnlPct: 0.5 }, c).rule).not.toBe("TRAILING_TP"); // below floor -> no
});

test("negative trailingMinExitPct restores pure drop-from-peak (legacy)", () => {
  const c = { ...cfg, trailingDropPct: 3, trailingMinExitPct: -100 };
  const d = evaluateRules({ ...healthy, peakPnlPct: 6, pnlPct: -5 }, c);
  expect(d.rule).toBe("TRAILING_TP");
  expect(d.action).toBe("CLOSE");
});
