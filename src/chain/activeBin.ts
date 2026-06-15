import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import type { ActiveBin } from "./types.js";

/** Read the current active bin + human price (token X priced in token Y) for a pool. */
export async function getActiveBin(ctx: ChainContext, poolAddress: string): Promise<ActiveBin> {
  const pool = await ctx.sdk.DLMM.create(ctx.connection, new PublicKey(poolAddress));
  const active = await pool.getActiveBin();
  const price = pool.fromPricePerLamport(Number(active.price.toString()));
  return { binId: active.binId, price };
}
