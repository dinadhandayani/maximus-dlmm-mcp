import type { ChainContext } from "../chain/context.js";
import type { Database } from "better-sqlite3";
import type { ScreenPool, ScreeningConfig } from "./types.js";
import type { GmgnTokenData } from "./gmgn.js";
import { batchGmgnTokenData } from "./gmgn.js";
import { getTokenNarrative } from "./token.js";
import { listOpenPositions } from "../db/repos/positions.js";
import { activeCooldownMints } from "../db/repos/cooldowns.js";
import { isBlacklisted, isBlocklisted } from "../db/repos/lists.js";
import { listWatch } from "../db/repos/watchlist.js";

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

/** Enriched pool with GMGN + ChainInsight narrative. */
export interface EnrichedPool extends ScreenPool {
  gmgn: GmgnTokenData;
  narrative: string | null;
}

/** Agent-specified filters for discover_meteora_pools. */
export interface DiscoverFilterArgs {
  timeframe?: string; // "5m", "1h", "24h", "7d"
  category?: string; // "trending", "top", "all"
  limit?: number;
  minTvl?: number;
  maxTvl?: number;
  minVolume?: number;
  minMcap?: number;
  maxMcap?: number;
  minHolders?: number;
  minBinStep?: number;
  maxBinStep?: number;
  maxVolatility?: number;
  minFeeActiveTvlRatio?: number;
  solQuoteOnly?: boolean;
  excludeCriticalWarnings?: boolean;
  excludeSupplyConcentration?: boolean;
}

/**
 * Discover Meteora pools + GMGN enrichment + DB exclusions.
 * Agent-specified filters; NO config from DB used for thresholds.
 * DB only used for state exclusions (positions/cooldowns/lists).
 */
export async function discoverEnrichedPools(
  ctx: ChainContext,
  db: Database,
  args: DiscoverFilterArgs
): Promise<{ pools: EnrichedPool[] }> {
  const cfg: ScreeningConfig = {
    timeframe: args.timeframe ?? "24h",
    category: args.category ?? "trending",
    pageSize: args.limit ?? 50,
    solQuoteOnly: args.solQuoteOnly ?? true,
    // Agent filter defaults (very permissive — agent can tighten)
    minTvl: args.minTvl ?? 0,
    maxTvl: args.maxTvl ?? null,
    minVolume: args.minVolume ?? 0,
    minMcap: args.minMcap ?? 0,
    maxMcap: args.maxMcap ?? Infinity,
    minHolders: args.minHolders ?? 0,
    minBinStep: args.minBinStep ?? 0,
    maxBinStep: args.maxBinStep ?? Infinity,
    maxVolatility: args.maxVolatility ?? Infinity,
    minFeeActiveTvlRatio: args.minFeeActiveTvlRatio ?? 0,
    // Unused in agent mode
    minOrganic: 0,
    minQuoteOrganic: 0,
    blockedLaunchpads: [],
    minTokenAgeHours: null,
    maxTokenAgeHours: null,
  };

  // 1. Fetch Meteora pools
  const raw = await discoverPools(ctx, cfg);

  // 2. Build DB exclusions
  const open = listOpenPositions(db);
  const occupiedPools = new Set(open.map((p) => p.pool));
  const occupiedMints = new Set(open.map((p) => p.base_mint));
  const cooldownMints = new Set(activeCooldownMints(db, Date.now()));
  const watchlistPools = new Set(listWatch(db).map((w) => w.pool));

  // 3. Filter by agent specs + DB exclusions
  const filtered = raw.filter((p) => {
    // Agent-specified filters
    if (args.minTvl && p.tvl < args.minTvl) return false;
    if (args.maxTvl && p.tvl > args.maxTvl) return false;
    if (args.minVolume && p.volume < args.minVolume) return false;
    if (args.minMcap && p.mcap < args.minMcap) return false;
    if (args.maxMcap && p.mcap > args.maxMcap) return false;
    if (args.minHolders && p.holders < args.minHolders) return false;
    if (args.minBinStep && p.binStep < args.minBinStep) return false;
    if (args.maxBinStep && p.binStep > args.maxBinStep) return false;
    if (args.maxVolatility && p.volatility > args.maxVolatility) return false;
    if (args.minFeeActiveTvlRatio && p.feeActiveTvlRatio < args.minFeeActiveTvlRatio) return false;

    // Safety flags
    if (args.excludeCriticalWarnings && p.hasCriticalWarnings) return false;
    if (args.excludeSupplyConcentration && p.hasHighSupplyConcentration) return false;

    // DB exclusions
    if (occupiedPools.has(p.poolAddress)) return false;
    if (occupiedMints.has(p.baseMint)) return false;
    if (cooldownMints.has(p.baseMint)) return false;
    if (watchlistPools.has(p.poolAddress)) return false;
    if (isBlacklisted(db, p.baseMint)) return false;
    if (p.dev && isBlocklisted(db, p.dev)) return false;

    return true;
  });

  // 4. Batch enrich with GMGN + narrative
  const mints = [...new Set(filtered.map((p) => p.baseMint))];
  const [gmgnMap, narratives] = await Promise.all([
    batchGmgnTokenData(mints),
    Promise.all(mints.map((m) => getTokenNarrative(ctx, m))),
  ]);
  const narrativeMap = new Map(narratives.map((n) => [n.mint, n.narrative]));

  const pools: EnrichedPool[] = filtered.map((p) => ({
    ...p,
    gmgn: gmgnMap.get(p.baseMint) ?? {
      mcap: 0,
      liquidity: 0,
      holders: 0,
      smartMoney: 0,
      kol: 0,
      rugRisk: 1,
      devHolderPct: 0,
      topHolderPct: 0,
      renounced: false,
    },
    narrative: narrativeMap.get(p.baseMint) ?? null,
  }));

  return { pools };
}
