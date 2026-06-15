import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";

export const DLMM_PROGRAM_ID = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";

export type StrategyName = "spot" | "curve" | "bid_ask";

const STRATEGY_KEY: Record<StrategyName, string> = {
  spot: "Spot",
  curve: "Curve",
  bid_ask: "BidAsk",
};

/** SOL (9 decimals) -> integer lamports BN, floored. */
export function solToLamports(amountSol: number): BN {
  return new BN(Math.floor(amountSol * 1e9));
}

/** Token UI amount -> integer smallest-unit BN, floored. */
export function tokenToLamports(amount: number, decimals: number): BN {
  return new BN(Math.floor(amount * 10 ** decimals));
}

/** Resolve the SDK StrategyType enum value for a strategy name. */
export function strategyTypeFor(sdk: ChainContext["sdk"], strategy: StrategyName): number {
  const key = STRATEGY_KEY[strategy];
  const value = key === undefined ? undefined : sdk.StrategyType[key];
  if (value === undefined) {
    throw new Error(`unknown strategy: ${strategy}`);
  }
  return value;
}

/**
 * Refuse to deploy into a bin range that needs Meteora bin-array initialization,
 * which costs ~BIN_ARRAY_FEE SOL of NON-REFUNDABLE pool rent per missing array.
 * Throws if any covering bin array account does not yet exist.
 */
export async function assertBinArraysExist(
  ctx: ChainContext,
  poolAddress: string,
  minBinId: number,
  maxBinId: number,
): Promise<void> {
  const lower = new BN(Math.min(minBinId, maxBinId));
  const upper = new BN(Math.max(minBinId, maxBinId));
  const keys = ctx.sdk.getBinArrayKeysCoverage(
    lower,
    upper,
    new PublicKey(poolAddress),
    new PublicKey(DLMM_PROGRAM_ID),
  );
  if (keys.length === 0) return;
  const accounts = await ctx.connection.getMultipleAccountsInfo(keys as PublicKey[]);
  const missing = accounts.filter((a) => a === null).length;
  if (missing > 0) {
    const fee = missing * (ctx.sdk.BIN_ARRAY_FEE ?? 0.071);
    throw new Error(
      `deploy refused: range needs ${missing} missing bin-array initialization(s) (~${fee} SOL non-refundable rent)`,
    );
  }
}
