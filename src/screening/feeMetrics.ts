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

export interface PoolMetrics24h {
  vol24hUsd: number;
  tvlUsd: number;
  /** Derived: fee_active_tvl_ratio (24h) × TVL — the entryGate fee-per-day input. */
  feePerDayUsd: number;
}

/**
 * Live 24h economics for a single pool, from the same Meteora endpoint the
 * discovery/feeMetrics path uses. Lets `check_watch` fetch its own inputs
 * instead of trusting harness-supplied numbers. Returns null when the pool is
 * missing or the API errors (caller treats null as fail-safe: not deploy-ready).
 */
export async function getPoolMetrics24h(ctx: ChainContext, poolAddress: string): Promise<PoolMetrics24h | null> {
  const params = new URLSearchParams({
    page_size: "1",
    timeframe: "24h",
    filter_by: `pool_address=${poolAddress}`,
  });
  try {
    const res = await ctx.fetchImpl(`${POOL_DISCOVERY_BASE}/pools?${params.toString()}`);
    if (!res.ok) return null;
    const body = (await res.json()) as {
      data?: Array<{ tvl?: number; active_tvl?: number; volume?: number; fee_active_tvl_ratio?: number }>;
    };
    const row = body.data?.[0];
    if (!row) return null;
    const tvlUsd =
      typeof row.tvl === "number" ? row.tvl : typeof row.active_tvl === "number" ? row.active_tvl : NaN;
    const vol24hUsd = typeof row.volume === "number" ? row.volume : NaN;
    const ratio = typeof row.fee_active_tvl_ratio === "number" ? row.fee_active_tvl_ratio : NaN;
    if (!Number.isFinite(tvlUsd) || !Number.isFinite(vol24hUsd) || !Number.isFinite(ratio)) return null;
    return { vol24hUsd, tvlUsd, feePerDayUsd: ratio * tvlUsd };
  } catch {
    return null;
  }
}

/**
 * The pool's traded volume (USD) over a single Meteora timeframe window (e.g.
 * "1h", "30m", "24h). Used by the watchlist re-entry trigger to detect a wake-up
 * faster than the 24h number can. Returns null on any error / missing / non-finite
 * volume (caller treats null as not-triggered — fail-safe).
 */
export async function getPoolVolume(
  ctx: ChainContext,
  poolAddress: string,
  timeframe: string,
): Promise<number | null> {
  const params = new URLSearchParams({
    page_size: "1",
    timeframe,
    filter_by: `pool_address=${poolAddress}`,
  });
  try {
    const res = await ctx.fetchImpl(`${POOL_DISCOVERY_BASE}/pools?${params.toString()}`);
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: Array<{ volume?: number }> };
    const vol = body.data?.[0]?.volume;
    return typeof vol === "number" && Number.isFinite(vol) ? vol : null;
  } catch {
    return null;
  }
}
