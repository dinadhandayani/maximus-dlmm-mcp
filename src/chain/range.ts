import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";

export interface BinRange {
  minBinId: number;
  maxBinId: number;
  binsBelow: number;
  binsAbove: number;
}

/**
 * Convert a price range expressed as percentages around the active price into
 * bin offsets. `lowerPct` is typically negative (e.g. -85 = 85% below active),
 * `upperPct` >= 0. Uses the SDK's getBinIdFromPrice (roundDown for the lower
 * bound, roundUp for the upper) — the same convention the deploy path uses.
 */
export async function computeBinRange(
  ctx: ChainContext,
  poolAddress: string,
  lowerPct: number,
  upperPct: number,
): Promise<BinRange> {
  const pool = await ctx.sdk.DLMM.create(ctx.connection, new PublicKey(poolAddress));
  const active = await pool.getActiveBin();
  const activeBin = active.binId;
  const price = pool.fromPricePerLamport(Number(active.price.toString()));
  const binStep = pool.lbPair.binStep;
  const lowerPrice = price * (1 + lowerPct / 100);
  const upperPrice = price * (1 + upperPct / 100);
  const minBinId = ctx.sdk.getBinIdFromPrice(lowerPrice, binStep, true);
  const maxBinId = ctx.sdk.getBinIdFromPrice(upperPrice, binStep, false);
  return {
    minBinId,
    maxBinId,
    binsBelow: Math.max(0, activeBin - minBinId),
    binsAbove: Math.max(0, maxBinId - activeBin),
  };
}
