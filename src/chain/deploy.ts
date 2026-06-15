import BN from "bn.js";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { Transaction } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import {
  assertBinArraysExist,
  solToLamports,
  strategyTypeFor,
  tokenToLamports,
  type StrategyName,
} from "./lifecycleHelpers.js";

/** Above this many bins, Solana realloc limits force the two-phase chunked path. */
const MAX_SINGLE_TX_BINS = 69;

export interface DeployArgs {
  poolAddress: string;
  strategy: StrategyName;
  amountSol: number;
  binsBelow: number;
  binsAbove: number;
  amountBase?: number;
}

export interface DeployResult {
  success: boolean;
  dryRun?: boolean;
  position?: string;
  txs?: string[];
  lowerBinId?: number;
  upperBinId?: number;
  error?: string;
}

async function sendMany(ctx: ChainContext, txs: Transaction | Transaction[], signers: Keypair[]): Promise<string[]> {
  const arr = Array.isArray(txs) ? txs : [txs];
  const sigs: string[] = [];
  for (let i = 0; i < arr.length; i++) {
    sigs.push(await ctx.sendTx(arr[i], i === 0 ? signers : signers.slice(0, 1)));
  }
  return sigs;
}

/** Open a position and add liquidity around the active bin. Honors ctx.dryRun. */
export async function deployPosition(ctx: ChainContext, args: DeployArgs): Promise<DeployResult> {
  let createdPosition: string | undefined;
  try {
    const pool = await ctx.sdk.DLMM.create(ctx.connection, new PublicKey(args.poolAddress));
    const active = await pool.getActiveBin();
    const minBinId = active.binId - args.binsBelow;
    const maxBinId = active.binId + args.binsAbove;
    const totalBins = maxBinId - minBinId + 1;

    await assertBinArraysExist(ctx, args.poolAddress, minBinId, maxBinId);

    const strategyType = strategyTypeFor(ctx.sdk, args.strategy);
    const totalYAmount = solToLamports(args.amountSol);
    let totalXAmount = new BN(0);
    if (args.amountBase && args.amountBase > 0) {
      const info = await ctx.connection.getParsedAccountInfo(new PublicKey(pool.lbPair.tokenXMint.toString()));
      const decimals = (info.value?.data as { parsed?: { info?: { decimals?: number } } } | undefined)?.parsed?.info?.decimals ?? 9;
      totalXAmount = tokenToLamports(args.amountBase, decimals);
    }

    if (ctx.dryRun) {
      return { success: true, dryRun: true, lowerBinId: minBinId, upperBinId: maxBinId };
    }

    const newPosition = Keypair.generate();
    createdPosition = newPosition.publicKey.toString();
    const strategy = { minBinId, maxBinId, strategyType };
    const txs: string[] = [];

    if (totalBins > MAX_SINGLE_TX_BINS) {
      const createTxs = await pool.createExtendedEmptyPosition(
        minBinId,
        maxBinId,
        newPosition.publicKey,
        ctx.wallet.publicKey,
      );
      txs.push(...(await sendMany(ctx, createTxs, [ctx.wallet, newPosition])));
      const addTxs = await pool.addLiquidityByStrategyChunkable({
        positionPubKey: newPosition.publicKey,
        user: ctx.wallet.publicKey,
        totalXAmount,
        totalYAmount,
        strategy,
        slippage: 10,
      });
      txs.push(...(await sendMany(ctx, addTxs, [ctx.wallet])));
    } else {
      const tx = await pool.initializePositionAndAddLiquidityByStrategy({
        positionPubKey: newPosition.publicKey,
        user: ctx.wallet.publicKey,
        totalXAmount,
        totalYAmount,
        strategy,
        slippage: 1000,
      });
      txs.push(...(await sendMany(ctx, tx, [ctx.wallet, newPosition])));
    }

    return {
      success: true,
      position: newPosition.publicKey.toString(),
      txs,
      lowerBinId: minBinId,
      upperBinId: maxBinId,
    };
  } catch (e) {
    return {
      success: false,
      error: e instanceof Error ? e.message : String(e),
      position: createdPosition,
    };
  }
}
