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
  // Non-finite numeric state means upstream valuation is broken (e.g. divide-by-zero
  // TVL or cost basis). Never silently STAY on garbage — every comparison below would
  // evaluate false and a position that should force-close would ride to unbounded loss
  // while the log says "all rules pass". Surface it so the guardian can alert/skip.
  for (const [k, v] of Object.entries(s)) {
    if (typeof v === "number" && !Number.isFinite(v)) {
      return {
        action: "STAY",
        rule: null,
        reason: `non-finite state: ${k}=${v}`,
        metrics: { invalid: true },
      };
    }
  }

  // 1. STOP_LOSS — hard floor on loss.
  if (s.pnlPct <= c.slPct) {
    return {
      action: "CLOSE",
      rule: "STOP_LOSS",
      reason: `pnl ${s.pnlPct}% <= stop-loss ${c.slPct}%`,
      metrics: { pnlPct: s.pnlPct, slPct: c.slPct },
    };
  }

  // 2. TAKE_PROFIT — hard close once the profit target is hit. Disabled when
  // takeProfitPct <= 0. Beats TRAILING_TP so a target reached on the way up
  // locks in immediately rather than waiting for a pullback.
  if (c.takeProfitPct > 0 && s.pnlPct >= c.takeProfitPct) {
    return {
      action: "CLOSE",
      rule: "TAKE_PROFIT",
      reason: `pnl ${s.pnlPct}% >= take-profit ${c.takeProfitPct}%`,
      metrics: { pnlPct: s.pnlPct, takeProfitPct: c.takeProfitPct },
    };
  }

  // 3. TRAILING_TP — lock in gains after being in profit. Arms only once the
  // peak has reached trailingActivationPct (and is positive); below that a tiny
  // early peak can't trigger a premature trailing close. The trailingMinExitPct
  // floor blocks a trailing exit while pnl is below it (default 0 = never close
  // at a loss; STOP_LOSS governs below the floor).
  const drop = s.peakPnlPct - s.pnlPct;
  if (
    s.peakPnlPct > 0 &&
    s.peakPnlPct >= c.trailingActivationPct &&
    drop >= c.trailingDropPct &&
    s.pnlPct >= c.trailingMinExitPct
  ) {
    return {
      action: "CLOSE",
      rule: "TRAILING_TP",
      reason: `dropped ${drop}% from peak ${s.peakPnlPct}% (>= ${c.trailingDropPct}%)`,
      metrics: { peakPnlPct: s.peakPnlPct, pnlPct: s.pnlPct, drop },
    };
  }

  // 4. OOR_ALL_QUOTE — out of range and fully converted to quote (all-SOL, e.g.
  // price pumped through the top). Take the SOL and leave; do NOT rebalance back
  // into a just-pumped token at a higher price. Re-entry is the harness's job.
  // Beats the OUT_OF_RANGE rebalance below; same skip/wait gating.
  if (!s.skipOor && !s.inRange && s.minutesOutOfRange >= c.oorWaitMinutes && s.quoteFrac >= 0.98) {
    return {
      action: "CLOSE",
      rule: "OOR_ALL_QUOTE",
      reason: `out of range ${s.minutesOutOfRange}min and all quote (${s.quoteFrac} >= 0.98) — taking SOL`,
      metrics: { minutesOutOfRange: s.minutesOutOfRange, oorWaitMinutes: c.oorWaitMinutes, quoteFrac: s.quoteFrac },
    };
  }

  // 4b. OOR_ALL_BASE — out of range and fully converted to base (all-token, e.g.
  // price dumped through the bottom). Take what's left and leave; do NOT rebalance
  // down into the just-dumped token (re-centering would close at the bottom and
  // redeploy lower — chasing the dump). STOP_LOSS guards loss before this; re-entry
  // is the harness's job. Mirror of OOR_ALL_QUOTE, beats the OUT_OF_RANGE rebalance.
  // Safe against broken valuation: quoteFrac is forced to 0 only when value is
  // unresolved (state.ts), but the cycle skips base-heavy positions with an
  // unresolved price BEFORE reaching here (cycle.ts), so 0 here means genuinely
  // all-base, never a fabricated value.
  if (!s.skipOor && !s.inRange && s.minutesOutOfRange >= c.oorWaitMinutes && s.quoteFrac <= 0.02) {
    return {
      action: "CLOSE",
      rule: "OOR_ALL_BASE",
      reason: `out of range ${s.minutesOutOfRange}min and all base (${s.quoteFrac} <= 0.02) — taking SOL, not chasing the dump`,
      metrics: { minutesOutOfRange: s.minutesOutOfRange, oorWaitMinutes: c.oorWaitMinutes, quoteFrac: s.quoteFrac },
    };
  }

  // 5. OUT_OF_RANGE — re-center once it has stayed out long enough.
  // Skip for token-side single-side positions that are out of range by design.
  if (!s.skipOor && !s.inRange && s.minutesOutOfRange >= c.oorWaitMinutes) {
    return {
      action: "REBALANCE",
      rule: "OUT_OF_RANGE",
      reason: `out of range ${s.minutesOutOfRange}min (>= ${c.oorWaitMinutes}min)`,
      metrics: { minutesOutOfRange: s.minutesOutOfRange, oorWaitMinutes: c.oorWaitMinutes },
    };
  }

  // 6. LOW_YIELD — cull unproductive positions, but only after a grace period.
  // LOW_YIELD uses exclusive `<`: a position earning exactly the threshold is acceptable
  // and kept (the other rules fire at their boundary; this one intentionally does not).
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
  return null; // STOP_LOSS, TAKE_PROFIT, TRAILING_TP
}
