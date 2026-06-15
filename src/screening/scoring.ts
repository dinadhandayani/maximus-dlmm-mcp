import type { ScreenPool } from "./types.js";

/**
 * Rank score for a candidate pool (higher = better). Ported verbatim from meridian:
 * fee/active-TVL dominates, organic is a strong secondary, volume + holders are minor.
 */
export function scoreCandidate(p: ScreenPool): number {
  return (
    (p.feeActiveTvlRatio || 0) * 1000 +
    (p.baseOrganic || 0) * 10 +
    (p.volume || 0) / 100 +
    (p.holders || 0) / 100
  );
}
