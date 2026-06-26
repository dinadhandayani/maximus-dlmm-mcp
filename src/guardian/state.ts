import type { PositionRow, SnapshotRow } from "../db/types.js";
import type { OnChainPosition, MeteoraPnlEntry } from "../chain/types.js";
import type { PositionState } from "./types.js";

/**
 * Minutes the position has been continuously out of range, derived from the
 * newest-first snapshot history. `currentInRange` is this tick's status. If in
 * range now, the streak is 0. Otherwise walk newest->older while still out of
 * range and measure from the oldest snapshot in that unbroken streak.
 */
export function minutesOutOfRangeFromSnapshots(
  currentInRange: boolean,
  snapshotsNewestFirst: SnapshotRow[],
  now: number,
): number {
  if (currentInRange) return 0;
  let oldestStreakTs = now;
  for (const s of snapshotsNewestFirst) {
    if (s.in_range === 1) break;
    oldestStreakTs = s.ts;
  }
  return Math.max(0, (now - oldestStreakTs) / 60_000);
}

/** SOL price of the base token implied by on-chain value (0 if no base held). */
export function impliedPriceSol(oc: OnChainPosition): number {
  return oc.baseAmount > 0 ? (oc.currentValueSol - oc.quoteAmount) / oc.baseAmount : 0;
}

/** SOL value of unclaimed fees (quote + base valued at the implied price). */
export function unclaimedFeeSol(oc: OnChainPosition): number {
  return oc.unclaimedFeeQuote + oc.unclaimedFeeBase * impliedPriceSol(oc);
}

/**
 * Build the rule-engine PositionState from the DB position row, current on-chain
 * data, the pool's 24h fee/TVL, recent snapshots, and now (ms). PnL% is measured
 * against the recorded SOL cost basis, counting current value + unclaimed fees.
 */
export function derivePositionState(
  position: PositionRow,
  onChain: OnChainPosition,
  feePerTvl24h: number,
  snapshotsNewestFirst: SnapshotRow[],
  now: number,
  realized: MeteoraPnlEntry | null = null,
): PositionState {
  let skipOor = false;
  try {
    skipOor = (JSON.parse(position.deploy_params || "{}") as { side?: string }).side === "token";
  } catch {
    skipOor = false;
  }
  const feeValueSol = unclaimedFeeSol(onChain);
  let pnlPct: number;
  if (realized && realized.depositsSol > 0) {
    // Full-meridian identity from Meteora /pnl history (real positions).
    const pnlSol =
      onChain.currentValueSol + feeValueSol + realized.withdrawalsSol + realized.claimedFeesSol - realized.depositsSol;
    pnlPct = (pnlSol / realized.depositsSol) * 100;
  } else {
    // Self-recorded fallback (paper, API down, or no deposit history): the cost
    // basis is what we recorded at deploy; fold claimed fees so a mid-life claim
    // does not fabricate a loss.
    const cost = position.deploy_amount_sol;
    pnlPct = Number.isFinite(cost) && cost > 0 ? ((onChain.currentValueSol + feeValueSol + position.claimed_fees_sol - cost) / cost) * 100 : 0;
  }
  const peakPnlPct = Math.max(position.peak_pnl_pct, pnlPct);
  const minutesOutOfRange = minutesOutOfRangeFromSnapshots(onChain.inRange, snapshotsNewestFirst, now);
  const minutesOpen = Math.max(0, (now - position.deployed_at) / 60_000);
  // Quote (SOL) share of liquidity value. 1 = base fully converted to SOL
  // (price pumped through the top). 0 on unresolved value — fail-safe so the
  // all-quote exit never fires on broken valuation.
  const quoteFrac = onChain.currentValueSol > 0 ? onChain.quoteAmount / onChain.currentValueSol : 0;
  // OOR direction: "none" = in range, "above" = pumped past upper bin (all quote),
  // "below" = dumped past lower bin (all base). Derived from bin position, not amounts.
  const oorDirection = onChain.inRange ? "none" : onChain.activeBin > onChain.upperBin ? "above" : "below";
  return {
    pnlPct,
    peakPnlPct,
    inRange: onChain.inRange,
    minutesOutOfRange,
    feePerTvl24h,
    minutesOpen,
    quoteFrac,
    skipOor,
    oorDirection,
  };
}
