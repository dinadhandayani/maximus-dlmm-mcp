import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";
import type { Transaction } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import { SOL_MINT } from "./context.js";
import { getWalletBalances } from "./balances.js";
import { swapToken } from "./swap.js";
import { settleFreedBase, type SettleOpts } from "./settle.js";

export interface CloseArgs {
  positionAddress: string;
  poolAddress: string;
  baseMint: string;
  /** Skip the base->SOL auto-swap after closing (default false). */
  skipSwap?: boolean;
  /** Internal: tune the post-close balance settle poll (indexer lag). */
  settle?: SettleOpts;
}

export interface CloseResult {
  success: boolean;
  dryRun?: boolean;
  txs?: string[];
  autoSwapped?: boolean;
  solReceived?: number;
  error?: string;
}

const WIDE_LOWER = -887272;
const WIDE_UPPER = 887272;

async function sendMany(ctx: ChainContext, txs: Transaction | Transaction[]): Promise<string[]> {
  const arr = Array.isArray(txs) ? txs : [txs];
  const sigs: string[] = [];
  for (const tx of arr) sigs.push(await ctx.sendTx(tx, [ctx.wallet]));
  return sigs;
}

/** Close a position (claim + remove all liquidity, or close-if-empty), then auto-swap base->SOL. */
export async function closePosition(ctx: ChainContext, args: CloseArgs): Promise<CloseResult> {
  if (ctx.dryRun) {
    return { success: true, dryRun: true };
  }
  try {
    const pool = await ctx.sdk.DLMM.create(ctx.connection, new PublicKey(args.poolAddress));
    const positionPubkey = new PublicKey(args.positionAddress);
    const pd = await pool.getPosition(positionPubkey);

    let baseBefore = 0;
    const willSwap = !args.skipSwap && args.baseMint && args.baseMint !== SOL_MINT;
    if (willSwap) {
      const pre = await getWalletBalances(ctx);
      baseBefore = pre.tokens.find((t) => t.mint === args.baseMint)?.amount ?? 0;
    }

    const data = pd.positionData;
    const fromBinId = data.lowerBinId ?? WIDE_LOWER;
    const toBinId = data.upperBinId ?? WIDE_UPPER;
    const hasLiquidity = (data.positionBinData ?? []).some(
      (b) => new BN(b.positionLiquidity || "0").gt(new BN(0)),
    );

    const txs: string[] = [];
    if (hasLiquidity) {
      const closeTx = await pool.removeLiquidity({
        user: ctx.wallet.publicKey,
        position: positionPubkey,
        fromBinId,
        toBinId,
        bps: new BN(10000),
        shouldClaimAndClose: true,
      });
      txs.push(...(await sendMany(ctx, closeTx)));
    } else {
      const closeTx = await pool.closePosition({
        owner: ctx.wallet.publicKey,
        position: { publicKey: positionPubkey },
      });
      txs.push(...(await sendMany(ctx, closeTx)));
    }

    const result: CloseResult = { success: true, txs };

    if (willSwap) {
      try {
        const freed = await settleFreedBase(ctx, args.baseMint, baseBefore, args.settle);
        if (freed > 0) {
          // IMPORTANT: call the chain-level swapToken directly, NOT the swap_token
          // MCP tool. closePosition runs inside the deploy/close handler's mutex
          // (t.mutex.runExclusive), and the mutex is non-reentrant — routing the
          // auto-swap through the mutex-guarded tool would deadlock silently. The
          // mutex now throws on reentrancy (defense-in-depth), but keep this call
          // chain-level so the swap can run under the close's existing hold.
          const swap = await swapToken(ctx, {
            inputMint: args.baseMint,
            outputMint: SOL_MINT,
            amount: freed,
          });
          if (swap.success) {
            result.autoSwapped = true;
            result.solReceived = swap.amountOut;
          }
        }
      } catch {
        // Auto-swap is best-effort; the close already succeeded.
      }
    }
    return result;
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}
