import { expect, test } from "vitest";
import { evaluateRules, deriveCooldown } from "../../src/guardian/rules.js";
import type { PositionState, RuleConfig, CooldownConfig } from "../../src/guardian/types.js";

const cfg: RuleConfig = {
  slPct: -20,
  trailingDropPct: 7,
  oorWaitMinutes: 30,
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
    { ...healthy, inRange: false, minutesOutOfRange: 40, feePerTvl24h: 0.0, minutesOpen: 200 },
    cfg,
  );
  expect(d.rule).toBe("OUT_OF_RANGE");
});

test("decision carries reason and metrics", () => {
  const d = evaluateRules({ ...healthy, pnlPct: -30 }, cfg);
  expect(d.reason.length).toBeGreaterThan(0);
  expect(d.metrics.pnlPct).toBe(-30);
});

const cdCfg: CooldownConfig = {
  lowYieldCooldownMs: 4 * 60 * 60 * 1000,
  repeatOorCooldownMs: 12 * 60 * 60 * 1000,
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

test("STOP_LOSS and TRAILING_TP impose no cooldown", () => {
  expect(deriveCooldown("STOP_LOSS", { priorOorEvents: 5 }, cdCfg)).toBeNull();
  expect(deriveCooldown("TRAILING_TP", { priorOorEvents: 5 }, cdCfg)).toBeNull();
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
