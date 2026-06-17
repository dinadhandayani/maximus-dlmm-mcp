/**
 * Entry economics gate — size-aware replacement for the flat `vol >= $100k/5m`
 * entry signal. Advisory: the external harness calls this (via the `check_entry`
 * MCP tool) before choosing to deploy. It is NOT enforced in any signing path.
 *
 * Two independent checks, both must pass:
 *   1. absolute 24h-volume floor  — kills dead/untradeable pools (exit-liquidity axis)
 *   2. size-diluted daily yield    — your fees ÷ your effective capital must clear a
 *      hurdle (worth-the-IL-risk axis). The `positionUsd` term in the denominator is
 *      your own capital diluting the pool, so the gate auto-tightens with size.
 */

export interface EntryGateConfig {
  /** Pool 24h volume (USD) must clear this — dead-pool floor. */
  minEntryVol24hUsd: number;
  /** Size-diluted daily fee yield (%) must clear this hurdle. */
  minEntryDailyYieldPct: number;
}

export interface EntryGateInput {
  /** Pool 24h volume, USD — aliveness / exit-liquidity proxy. */
  vol24hUsd: number;
  /** Pool total fees per day, USD. */
  feePerDayUsd: number;
  /** Pool TVL, USD. */
  poolTvlUsd: number;
  /** Intended position size, USD. */
  positionUsd: number;
}

export interface EntryGateResult {
  ok: boolean;
  reason: string;
  /** Your expected daily fee yield (%) after your capital dilutes the pool. */
  dilutedDailyYieldPct: number;
  /** poolTvl + your position — the denominator your fees are spread over. */
  effectiveTvlUsd: number;
}

const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");

/**
 * Decide whether a pool's economics justify entering at a given position size.
 * Fail-safe: any non-finite input, non-positive position, or negative TVL rejects
 * (a missing price/volume must never produce a silent pass — see CLAUDE.md invariants).
 */
export function entryGate(i: EntryGateInput, cfg: EntryGateConfig): EntryGateResult {
  const nums = [i.vol24hUsd, i.feePerDayUsd, i.poolTvlUsd, i.positionUsd];
  if (nums.some((n) => !Number.isFinite(n)) || i.positionUsd <= 0 || i.poolTvlUsd < 0) {
    return {
      ok: false,
      reason: "invalid or missing pool economics",
      dilutedDailyYieldPct: 0,
      effectiveTvlUsd: 0,
    };
  }

  const effectiveTvlUsd = i.poolTvlUsd + i.positionUsd;
  const dilutedDailyYieldPct = (i.feePerDayUsd / effectiveTvlUsd) * 100;

  if (i.vol24hUsd < cfg.minEntryVol24hUsd) {
    return {
      ok: false,
      reason: `pool too thin: 24h vol $${fmt(i.vol24hUsd)} < floor $${fmt(cfg.minEntryVol24hUsd)}`,
      dilutedDailyYieldPct,
      effectiveTvlUsd,
    };
  }

  if (dilutedDailyYieldPct < cfg.minEntryDailyYieldPct) {
    return {
      ok: false,
      reason: `yield too low: ${dilutedDailyYieldPct.toFixed(2)}%/day diluted < ${cfg.minEntryDailyYieldPct}% hurdle`,
      dilutedDailyYieldPct,
      effectiveTvlUsd,
    };
  }

  return {
    ok: true,
    reason: `ok: ${dilutedDailyYieldPct.toFixed(2)}%/day diluted yield, 24h vol $${fmt(i.vol24hUsd)}`,
    dilutedDailyYieldPct,
    effectiveTvlUsd,
  };
}
