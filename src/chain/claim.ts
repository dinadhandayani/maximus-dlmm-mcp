import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";

export interface ClaimArgs {
  positionAddress: string;
  poolAddress: string;
}

export interface ClaimResult {
  success: boolean;
  dryRun?: boolean;
  claimed?: boolean;
  txs?: string[];
  error?: string;
}

/** Claim accrued swap fees for a position. Honors ctx.dryRun. */
export async function claimFees(ctx: ChainContext, args: ClaimArgs): Promise<ClaimResult> {
  if (ctx.dryRun) {
    return { success: true, dryRun: true };
  }
  try {
    const pool = await ctx.sdk.DLMM.create(ctx.connection, new PublicKey(args.poolAddress));
    const positionData = await pool.getPosition(new PublicKey(args.positionAddress));
    const txs = await pool.claimSwapFee({ owner: ctx.wallet.publicKey, position: positionData });
    if (txs.length === 0) {
      return { success: true, claimed: false, txs: [] };
    }
    const sigs: string[] = [];
    for (const tx of txs) {
      sigs.push(await ctx.sendTx(tx, [ctx.wallet]));
    }
    return { success: true, claimed: true, txs: sigs };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}
