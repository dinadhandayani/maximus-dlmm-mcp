import type { ChainContext } from "../chain/context.js";
import { POOL_DISCOVERY_BASE } from "./discovery.js";

/**
 * The pool's fee/active-TVL ratio over the trailing 24h (a fraction, 0.05 = 5%).
 * The guardian's LOW_YIELD rule compares this against lowYieldThreshold.
 * Returns null when the pool is not found or the API errors.
 */
export async function getPoolFeePerTvl24h(ctx: ChainContext, poolAddress: string): Promise<number | null> {
  const params = new URLSearchParams({
    page_size: "1",
    timeframe: "24h",
    filter_by: `pool_address=${poolAddress}`,
  });
  try {
    const res = await ctx.fetchImpl(`${POOL_DISCOVERY_BASE}/pools?${params.toString()}`);
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: Array<{ fee_active_tvl_ratio?: number }> };
    const row = body.data?.[0];
    if (!row || typeof row.fee_active_tvl_ratio !== "number") return null;
    return row.fee_active_tvl_ratio;
  } catch {
    return null;
  }
}
