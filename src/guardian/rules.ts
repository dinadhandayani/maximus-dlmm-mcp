import type {
  CooldownConfig,
  CooldownSpec,
  PositionState,
  RuleConfig,
  RuleDecision,
  RuleType,
} from "./types.js";

/**
 * Evaluate the exit rules for one position. Pure: same inputs → same output.
 * Rules are checked in fixed priority order; the first to fire wins.
 */
export function evaluateRules(s: PositionState, c: RuleConfig): RuleDecision {
  // 1. STOP_LOSS — hard floor on loss.
  if (s.pnlPct <= c.slPct) {
    return {
      action: "CLOSE",
      rule: "STOP_LOSS",
      reason: `pnl ${s.pnlPct}% <= stop-loss ${c.slPct}%`,
      metrics: { pnlPct: s.pnlPct, slPct: c.slPct },
    };
  }

  // 2. TRAILING_TP — lock in gains after being in profit.
  const drop = s.peakPnlPct - s.pnlPct;
  if (s.peakPnlPct > 0 && drop >= c.trailingDropPct) {
    return {
      action: "CLOSE",
      rule: "TRAILING_TP",
      reason: `dropped ${drop}% from peak ${s.peakPnlPct}% (>= ${c.trailingDropPct}%)`,
      metrics: { peakPnlPct: s.peakPnlPct, pnlPct: s.pnlPct, drop },
    };
  }

  // 3. OUT_OF_RANGE — re-center once it has stayed out long enough.
  if (!s.inRange && s.minutesOutOfRange >= c.oorWaitMinutes) {
    return {
      action: "REBALANCE",
      rule: "OUT_OF_RANGE",
      reason: `out of range ${s.minutesOutOfRange}min (>= ${c.oorWaitMinutes}min)`,
      metrics: { minutesOutOfRange: s.minutesOutOfRange, oorWaitMinutes: c.oorWaitMinutes },
    };
  }

  // 4. LOW_YIELD — cull unproductive positions, but only after a grace period.
  if (s.minutesOpen >= c.lowYieldGraceMinutes && s.feePerTvl24h < c.lowYieldThreshold) {
    return {
      action: "CLOSE",
      rule: "LOW_YIELD",
      reason: `fee/tvl ${s.feePerTvl24h} < ${c.lowYieldThreshold} after ${s.minutesOpen}min`,
      metrics: { feePerTvl24h: s.feePerTvl24h, lowYieldThreshold: c.lowYieldThreshold },
    };
  }

  return { action: "STAY", rule: null, reason: "all rules pass", metrics: {} };
}

/**
 * Derive the cooldown to apply to a pool after the guardian executes `rule`.
 * `priorOorEvents` is how many OUT_OF_RANGE events the pool has already had
 * (this evaluation makes it priorOorEvents + 1). Returns null for no cooldown.
 */
export function deriveCooldown(
  rule: RuleType,
  ctx: { priorOorEvents: number },
  c: CooldownConfig,
): CooldownSpec | null {
  if (rule === "LOW_YIELD") {
    return { ms: c.lowYieldCooldownMs, reason: "low_yield" };
  }
  if (rule === "OUT_OF_RANGE") {
    const totalOor = ctx.priorOorEvents + 1;
    if (totalOor >= 3) {
      return { ms: c.repeatOorCooldownMs, reason: "repeat_oor" };
    }
    return null;
  }
  return null; // STOP_LOSS, TRAILING_TP
}
