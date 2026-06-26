import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import type { OnChainPosition } from "./types.js";

export interface GetPositionsOptions {
  /**
   * Resolves the price of a pool's base token (token X) in SOL, given the pool
   * address and its current active bin. Defaults to 0 if not provided.
   */
  priceResolver?: (poolAddress: string, activeBin: number) => Promise<number>;
}

function toNum(v: { toString(): string }): number {
  const n = Number(v.toString());
  return Number.isFinite(n) ? n : 0;
}

/** Read all open positions for the wallet, with on-chain amounts, fees, and SOL value. */
export async function getOnChainPositions(
  ctx: ChainContext,
  opts: GetPositionsOptions = {},
): Promise<OnChainPosition[]> {
  const map = await ctx.sdk.DLMM.getAllLbPairPositionsByUser(
    ctx.connection,
    new PublicKey(ctx.walletAddress),
  );
  const out: OnChainPosition[] = [];
  for (const [poolAddress, info] of map.entries()) {
    const decX = info.tokenX.mint.decimals ?? 9;
    const decY = info.tokenY.mint.decimals ?? 9;
    const baseMint = info.tokenX.mint.address.toString();
    const activeBin = info.lbPair.activeId;
    let priceInSol = 0;
    if (opts.priceResolver) {
      const resolved = await opts.priceResolver(poolAddress, activeBin);
      priceInSol = Number.isFinite(resolved) ? resolved : 0;
    }
    for (const p of info.lbPairPositionsData) {
      const d = p.positionData;
      const baseAmount = toNum(d.totalXAmount) / 10 ** decX;
      const quoteAmount = toNum(d.totalYAmount) / 10 ** decY;
      const unclaimedFeeBase = toNum(d.feeX) / 10 ** decX;
      const unclaimedFeeQuote = toNum(d.feeY) / 10 ** decY;
      out.push({
        position: p.publicKey.toString(),
        pool: poolAddress,
        baseMint,
        lowerBin: d.lowerBinId,
        upperBin: d.upperBinId,
        activeBin,
        inRange: activeBin >= d.lowerBinId && activeBin <= d.upperBinId,
        baseAmount,
        quoteAmount,
        unclaimedFeeBase,
        unclaimedFeeQuote,
        currentValueSol: quoteAmount + baseAmount * priceInSol,
      });
    }
  }
  return out;
}
