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

  // 4. OOR_ALL_QUOTE — out of range past the UPPER bin (price pumped through top).
  // Mathematically must be all-SOL; take it and leave. Re-entry is the harness's job.
  // Beats OUT_OF_RANGE below; same skip/wait gating.
  if (!s.skipOor && s.oorDirection === "above" && s.minutesOutOfRange >= c.oorAllQuoteWaitMinutes) {
    return {
      action: "CLOSE",
      rule: "OOR_ALL_QUOTE",
      reason: `pumped past upper bin ${s.minutesOutOfRange}min ago (>= ${c.oorAllQuoteWaitMinutes}min) — taking SOL`,
      metrics: { minutesOutOfRange: s.minutesOutOfRange, oorAllQuoteWaitMinutes: c.oorAllQuoteWaitMinutes },
    };
  }

  // 4b. OOR_ALL_BASE — out of range past the LOWER bin (price dumped through bottom).
  // Mathematically must be all-token; take what's left and leave. STOP_LOSS guards
  // loss before this; re-entry is the harness's job. Mirror of OOR_ALL_QUOTE.
  if (!s.skipOor && s.oorDirection === "below" && s.minutesOutOfRange >= c.oorAllBaseWaitMinutes) {
    return {
      action: "CLOSE",
      rule: "OOR_ALL_BASE",
      reason: `dumped past lower bin ${s.minutesOutOfRange}min ago (>= ${c.oorAllBaseWaitMinutes}min) — taking SOL`,
      metrics: { minutesOutOfRange: s.minutesOutOfRange, oorAllBaseWaitMinutes: c.oorAllBaseWaitMinutes },
    };
  }

  // 5. OUT_OF_RANGE — a position OOR for long enough but not yet all-quote/all-base
  // (the window between "price crossed a bin edge" and "fully one-sided"). It earns
  // no fees while idle; close it and let the harness re-enter if it wants to. The
  // guardian is exit-only — it never re-centers. Skip for token-side single-side
  // positions that are out of range by design.
  if (!s.skipOor && !s.inRange && s.minutesOutOfRange >= c.oorWaitMinutes) {
    return {
      action: "CLOSE",
      rule: "OUT_OF_RANGE",
      reason: `out of range ${s.minutesOutOfRange}min (>= ${c.oorWaitMinutes}min) — closing, re-entry is the harness's job`,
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
 * Derive the cooldown to apply to a token after the guardian executes `rule`.
 * Returns null for no cooldown. Cooldown is per-token (base_mint), not per-pool.
 *
 * OUT_OF_RANGE uses the same default close cooldown as the OOR_ALL_* rules — the
 * guardian no longer re-centers (no repeat-OOR escalation), so all OOR closes are
 * throttled uniformly.
 */
export function deriveCooldown(rule: RuleType, c: CooldownConfig): CooldownSpec | null {
  if (rule === "STOP_LOSS") {
    return { ms: c.stopLossCooldownMs, reason: "stop_loss" };
  }
  if (rule === "TAKE_PROFIT" || rule === "TRAILING_TP") {
    return { ms: c.takeProfitCooldownMs, reason: "take_profit" };
  }
  if (rule === "OOR_ALL_QUOTE" || rule === "OOR_ALL_BASE" || rule === "OUT_OF_RANGE") {
    return { ms: c.defaultCloseCooldownMs, reason: "oor_close" };
  }
  if (rule === "LOW_YIELD") {
    return { ms: c.lowYieldCooldownMs, reason: "low_yield" };
  }
  return null;
}
