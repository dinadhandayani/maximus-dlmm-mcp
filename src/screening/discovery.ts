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
  const tvlRaw = r.tvl ?? r.active_tvl;
  const activeTvlRaw = r.active_tvl ?? r.tvl;
  const priceChangeRaw = r.pool_price_change_pct;
  return {
    poolAddress: r.pool_address ?? r.address ?? "",
    name: r.name ?? "",
    tvl: tvlRaw != null ? num(tvlRaw) : NaN,
    activeTvl: activeTvlRaw != null ? num(activeTvlRaw) : NaN,
    volume: r.volume != null ? num(r.volume) : NaN,
    feeActiveTvlRatio: r.fee_active_tvl_ratio != null ? num(r.fee_active_tvl_ratio) : NaN,
    volatility: r.volatility != null ? num(r.volatility) : NaN,
    binStep: r.dlmm_params?.bin_step != null ? num(r.dlmm_params.bin_step) : NaN,
    baseMint: x.address ?? "",
    baseSymbol: x.symbol ?? "",
    quoteMint: y.address ?? "",
    quoteSymbol: y.symbol ?? "",
    baseOrganic: x.organic_score != null ? num(x.organic_score) : NaN,
    quoteOrganic: y.organic_score != null ? num(y.organic_score) : NaN,
    mcap: x.market_cap != null ? num(x.market_cap) : NaN,
    holders: r.base_token_holders != null ? num(r.base_token_holders) : NaN,
    launchpad: x.launchpad ?? null,
    dev: x.dev ?? null,
    createdAt: x.created_at != null ? num(x.created_at) : null,
    hasCriticalWarnings: r.base_token_has_critical_warnings === true,
    hasHighSupplyConcentration: r.base_token_has_high_supply_concentration === true,
    hasHighSingleOwnership: r.base_token_has_high_single_ownership === true,
    quoteHasCriticalWarnings: r.quote_token_has_critical_warnings === true,
    poolType: r.pool_type ?? null,
    priceChangePct: priceChangeRaw != null && Number.isFinite(num(priceChangeRaw)) ? num(priceChangeRaw) : 0,
    priceTrend: r.price_trend ?? null,
    swapCount: r.swap_count != null ? num(r.swap_count) : NaN,
    uniqueTraders: r.unique_traders != null ? num(r.unique_traders) : NaN,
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
