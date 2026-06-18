import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import { SOL_MINT } from "./context.js";
import { getWalletBalances } from "./balances.js";
import { swapToken } from "./swap.js";
import { settleFreedBase, type SettleOpts } from "./settle.js";

export interface ClaimArgs {
  positionAddress: string;
  poolAddress: string;
  /** Base-token mint; required to auto-swap the claimed base fee to SOL. */
  baseMint?: string;
  /** Skip the base->SOL auto-swap after claiming (default false). */
  skipSwap?: boolean;
  /** Min SOL value of the freed base before swapping (dust guard; default 0). */
  minSwapSol?: number;
  /** Internal: tune the post-claim balance settle poll (indexer lag). */
  settle?: SettleOpts;
}

export interface ClaimResult {
  success: boolean;
  dryRun?: boolean;
  claimed?: boolean;
  txs?: string[];
  error?: string;
  autoSwapped?: boolean;
  solReceived?: number;
  swapSkipped?: string;
}

/** Claim accrued swap fees for a position, then (live only, best-effort) swap the
 *  freed base-token fee to SOL when its value clears minSwapSol. Honors ctx.dryRun. */
export async function claimFees(ctx: ChainContext, args: ClaimArgs): Promise<ClaimResult> {
  if (ctx.dryRun) {
    return { success: true, dryRun: true };
  }
  try {
    const pool = await ctx.sdk.DLMM.create(ctx.connection, new PublicKey(args.poolAddress));

    const willSwap = !args.skipSwap && !!args.baseMint && args.baseMint !== SOL_MINT;
    let baseBefore = 0;
    if (willSwap) {
      const pre = await getWalletBalances(ctx);
      baseBefore = pre.tokens.find((t) => t.mint === args.baseMint)?.amount ?? 0;
    }

    const positionData = await pool.getPosition(new PublicKey(args.positionAddress));
    const txs = await pool.claimSwapFee({ owner: ctx.wallet.publicKey, position: positionData });
    if (txs.length === 0) {
      return { success: true, claimed: false, txs: [] };
    }
    const sigs: string[] = [];
    for (const tx of txs) {
      sigs.push(await ctx.sendTx(tx, [ctx.wallet]));
    }
    const result: ClaimResult = { success: true, claimed: true, txs: sigs };

    if (willSwap) {
      try {
        const freed = await settleFreedBase(ctx, args.baseMint as string, baseBefore, args.settle);
        if (freed > 0) {
          const active = await pool.getActiveBin();
          const priceInSol = pool.fromPricePerLamport(Number(active.price.toString()));
          const freedSol = freed * priceInSol;
          if (freedSol >= (args.minSwapSol ?? 0)) {
            const swap = await swapToken(ctx, {
              inputMint: args.baseMint as string,
              outputMint: SOL_MINT,
              amount: freed,
            });
            if (swap.success) {
              result.autoSwapped = true;
              result.solReceived = swap.amountOut;
            } else {
              result.swapSkipped = "swap failed";
            }
          } else {
            result.swapSkipped = "below minSwapSol";
          }
        }
      } catch {
        // Auto-swap is best-effort; the claim already succeeded.
        result.swapSkipped = "swap error";
      }
    }
    return result;
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}
