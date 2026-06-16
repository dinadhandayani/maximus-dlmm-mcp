export type FlipLeg = "sol" | "token";
export type FlipAction = "FLIP_TO_TOKEN" | "FLIP_TO_SOL" | "HOLD";

export interface FlipState {
  leg: FlipLeg;
  inRange: boolean;
  activeBin: number;
  lowerBin: number;
  upperBin: number;
}

/**
 * Decide the next flip move. A sol-leg (bids below) converts to token once the
 * active bin falls below the whole range; a token-leg (asks above) converts to
 * SOL once the active bin rises above the whole range. Otherwise hold.
 */
export function evaluateFlip(f: FlipState): FlipAction {
  if (f.leg === "sol" && !f.inRange && f.activeBin < f.lowerBin) return "FLIP_TO_TOKEN";
  if (f.leg === "token" && !f.inRange && f.activeBin > f.upperBin) return "FLIP_TO_SOL";
  return "HOLD";
}
