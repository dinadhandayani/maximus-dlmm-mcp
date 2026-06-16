import { getOnChainPositions } from "../chain/positions.js";
import { getActiveBin } from "../chain/activeBin.js";
import { closePosition } from "../chain/close.js";
import { deployPosition } from "../chain/deploy.js";
import { getPoolFeePerTvl24h } from "../screening/feeMetrics.js";
import { getWalletBalances } from "../chain/balances.js";

/**
 * The chain/screening operations the guardian needs, injected so the runtime is
 * unit-testable with fakes. Production wiring uses realGuardianDeps().
 * `getActiveBin` is the price source for valuing the base side of a position
 * (without it, base holdings value at 0 -> a healthy in-range position reads a
 * large false loss).
 */
export interface GuardianDeps {
  getOnChainPositions: typeof getOnChainPositions;
  getActiveBin: typeof getActiveBin;
  getPoolFeePerTvl24h: typeof getPoolFeePerTvl24h;
  closePosition: typeof closePosition;
  deployPosition: typeof deployPosition;
  getWalletBalances: typeof getWalletBalances;
}

export function realGuardianDeps(): GuardianDeps {
  return { getOnChainPositions, getActiveBin, getPoolFeePerTvl24h, closePosition, deployPosition, getWalletBalances };
}
