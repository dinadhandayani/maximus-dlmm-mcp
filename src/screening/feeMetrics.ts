import type { ChainContext } from "../chain/context.js";
import { POOL_DISCOVERY_BASE } from "./discovery.js";

/**
 * The pool's fee/active-TVL ratio over the trailing 24h as a FRACTION
 * (0.05 = 5%/day). Meteora's `fee_active_tvl_ratio` is a PERCENT (3.02 = 3.02%),
 * so it is divided by 100 here — the guardian's LOW_YIELD rule compares this
 * against `lowYieldThreshold`, which is a fraction. Returns null when the pool is
 * not found or the API errors.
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
    return row.fee_active_tvl_ratio / 100; // percent → fraction
  } catch {
    return null;
  }
}

export interface PoolMetrics24h {
  vol24hUsd: number;
  tvlUsd: number;
  /** Pool daily fees, USD — the entryGate fee-per-day input. Taken from the
   *  API's direct `fee` field when present; otherwise derived as
   *  fee_active_tvl_ratio/100 × TVL (the ratio is a PERCENT, 3.02 = 3.02%/day). */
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
      data?: Array<{ tvl?: number; active_tvl?: number; volume?: number; fee_active_tvl_ratio?: number; fee?: number }>;
    };
    const row = body.data?.[0];
    if (!row) return null;
    const tvlUsd =
      typeof row.tvl === "number" ? row.tvl : typeof row.active_tvl === "number" ? row.active_tvl : NaN;
    const vol24hUsd = typeof row.volume === "number" ? row.volume : NaN;
    // fee_active_tvl_ratio is a PERCENT (3.02 = 3.02%/day) → daily fee = ratio/100 × TVL.
    // Prefer the API's direct `fee` (USD/day) when present — no unit conversion.
    const ratio = typeof row.fee_active_tvl_ratio === "number" ? row.fee_active_tvl_ratio : NaN;
    const feePerDayUsd = typeof row.fee === "number" ? row.fee : (ratio / 100) * tvlUsd;
    if (!Number.isFinite(tvlUsd) || !Number.isFinite(vol24hUsd) || !Number.isFinite(feePerDayUsd)) return null;
    return { vol24hUsd, tvlUsd, feePerDayUsd };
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

export interface PoolSnapshotMetrics {
  tvlUsd: number;
  vol24hUsd: number;
  feePerTvl: number;   // fee_active_tvl_ratio over 24h (a fraction; 0.05 = 5%)
  volatility: number;  // Meteora's 24h volatility figure
}

/**
 * One-shot 24h pool snapshot for decision-log enrichment: TVL, 24h volume,
 * fee/TVL ratio and volatility — all from a single Meteora /pools row. Returns
 * null on any error / missing pool (individual non-finite fields fall through as
 * NaN so callers can still log the ones that resolved). Callers treat null as
 * "omit"; this never fails the deploy/close it annotates.
 */
export async function getPoolSnapshotMetrics(
  ctx: ChainContext,
  poolAddress: string,
): Promise<PoolSnapshotMetrics | null> {
  const params = new URLSearchParams({
    page_size: "1",
    timeframe: "24h",
    filter_by: `pool_address=${poolAddress}`,
  });
  try {
    const res = await ctx.fetchImpl(`${POOL_DISCOVERY_BASE}/pools?${params.toString()}`);
    if (!res.ok) return null;
    const body = (await res.json()) as {
      data?: Array<{ tvl?: number; active_tvl?: number; volume?: number; fee_active_tvl_ratio?: number; volatility?: number }>;
    };
    const row = body.data?.[0];
    if (!row) return null;
    const tvlUsd =
      typeof row.tvl === "number" ? row.tvl : typeof row.active_tvl === "number" ? row.active_tvl : NaN;
    return {
      tvlUsd,
      vol24hUsd: typeof row.volume === "number" ? row.volume : NaN,
      feePerTvl: typeof row.fee_active_tvl_ratio === "number" ? row.fee_active_tvl_ratio : NaN,
      volatility: typeof row.volatility === "number" ? row.volatility : NaN,
    };
  } catch {
    return null;
  }
}

/**
 * Best-effort flat fragment for an appendDecision `metrics` object. Always
 * resolves (never throws); returns {} when the snapshot is unavailable, and
 * omits any individual field that came back non-finite. Used to annotate
 * deploy/close decisions with the pool's TVL / 24h vol / fee-TVL / volatility.
 */
export async function poolMetricsLogFragment(
  ctx: ChainContext,
  poolAddress: string,
): Promise<Record<string, number>> {
  try {
    const m = await getPoolSnapshotMetrics(ctx, poolAddress);
    if (!m) return {};
    const out: Record<string, number> = {};
    if (Number.isFinite(m.tvlUsd)) out.tvlUsd = m.tvlUsd;
    if (Number.isFinite(m.vol24hUsd)) out.vol24hUsd = m.vol24hUsd;
    if (Number.isFinite(m.feePerTvl)) out.feePerTvl = m.feePerTvl;
    if (Number.isFinite(m.volatility)) out.volatility = m.volatility;
    return out;
  } catch {
    return {};
  }
}
