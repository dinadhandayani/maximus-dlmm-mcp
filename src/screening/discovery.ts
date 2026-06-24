import type { ChainContext } from "../chain/context.js";
import type { ScreenPool, ScreeningConfig } from "./types.js";

export const POOL_DISCOVERY_BASE = "https://pool-discovery-api.datapi.meteora.ag";

/** wSOL mint. The discovery API has no server-side quote filter (verified), so
 *  SOL-quote screening is applied client-side after normalize. */
const SOL_MINT = "So11111111111111111111111111111111111111112";

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

interface RawToken {
  address?: string;
  symbol?: string;
  market_cap?: number;
  organic_score?: number;
  launchpad?: string;
  dev?: string;
  created_at?: number;
}

interface RawPool {
  pool_address?: string;
  address?: string;
  name?: string;
  tvl?: number;
  active_tvl?: number;
  volume?: number;
  fee_active_tvl_ratio?: number;
  volatility?: number;
  dlmm_params?: { bin_step?: number };
  base_token_holders?: number;
  pool_type?: string;
  base_token_has_critical_warnings?: boolean;
  base_token_has_high_supply_concentration?: boolean;
  base_token_has_high_single_ownership?: boolean;
  quote_token_has_critical_warnings?: boolean;
  swap_count?: number;
  unique_traders?: number;
  token_x?: RawToken;
  token_y?: RawToken;
  pool_price_change_pct?: number;
  price_trend?: string;
}

function normalize(r: RawPool): ScreenPool {
  const x = r.token_x ?? {};
  const y = r.token_y ?? {};
  return {
    poolAddress: r.pool_address ?? r.address ?? "",
    name: r.name ?? "",
    tvl: num(r.tvl ?? r.active_tvl),
    volume: num(r.volume),
    feeActiveTvlRatio: num(r.fee_active_tvl_ratio),
    volatility: num(r.volatility),
    binStep: num(r.dlmm_params?.bin_step),
    baseMint: x.address ?? "",
    baseSymbol: x.symbol ?? "",
    quoteMint: y.address ?? "",
    quoteSymbol: y.symbol ?? "",
    baseOrganic: num(x.organic_score),
    quoteOrganic: num(y.organic_score),
    mcap: num(x.market_cap),
    holders: num(r.base_token_holders),
    launchpad: x.launchpad ?? null,
    dev: x.dev ?? null,
    createdAt: x.created_at != null ? num(x.created_at) : null,
    hasCriticalWarnings: r.base_token_has_critical_warnings === true,
    hasHighSupplyConcentration: r.base_token_has_high_supply_concentration === true,
    hasHighSingleOwnership: r.base_token_has_high_single_ownership === true,
    quoteHasCriticalWarnings: r.quote_token_has_critical_warnings === true,
    poolType: r.pool_type ?? null,
    priceChangePct: Number.isFinite(num(r.pool_price_change_pct)) ? num(r.pool_price_change_pct) : 0,
    priceTrend: r.price_trend ?? null,
    swapCount: num(r.swap_count),
    uniqueTraders: num(r.unique_traders),
  };
}

/** Fetch trending DLMM pools from the Meteora Pool Discovery API and normalize them. */
export async function discoverPools(ctx: ChainContext, cfg: ScreeningConfig): Promise<ScreenPool[]> {
  const params = new URLSearchParams({
    page_size: String(cfg.pageSize),
    timeframe: cfg.timeframe,
    category: cfg.category,
  });
  try {
    const res = await ctx.fetchImpl(`${POOL_DISCOVERY_BASE}/pools?${params.toString()}`);
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: RawPool[] };
    return (body.data ?? [])
      .map(normalize)
      .filter((p) => p.poolAddress !== "")
      .filter((p) => !cfg.solQuoteOnly || p.quoteMint === SOL_MINT);
  } catch {
    return [];
  }
}
