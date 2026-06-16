import type { PositionRow, SnapshotRow } from "../db/types.js";
import type { OnChainPosition } from "../chain/types.js";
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
): PositionState {
  let skipOor = false;
  try {
    skipOor = (JSON.parse(position.deploy_params || "{}") as { side?: string }).side === "token";
  } catch {
    skipOor = false;
  }
  const impliedPrice = onChain.baseAmount > 0 ? (onChain.currentValueSol - onChain.quoteAmount) / onChain.baseAmount : 0;
  const feeValueSol = onChain.unclaimedFeeQuote + onChain.unclaimedFeeBase * impliedPrice;
  const totalValueSol = onChain.currentValueSol + feeValueSol;
  const cost = position.deploy_amount_sol;
  const pnlPct = cost > 0 ? ((totalValueSol - cost) / cost) * 100 : 0;
  const peakPnlPct = Math.max(position.peak_pnl_pct, pnlPct);
  const minutesOutOfRange = minutesOutOfRangeFromSnapshots(onChain.inRange, snapshotsNewestFirst, now);
  const minutesOpen = Math.max(0, (now - position.deployed_at) / 60_000);
  return {
    pnlPct,
    peakPnlPct,
    inRange: onChain.inRange,
    minutesOutOfRange,
    feePerTvl24h,
    minutesOpen,
    skipOor,
  };
}
