/** A pool normalized from the Meteora Pool Discovery API into a flat value. */
export interface ScreenPool {
  poolAddress: string;
  name: string;
  tvl: number;
  volume: number;
  feeActiveTvlRatio: number;
  volatility: number;
  binStep: number;
  baseMint: string;
  baseSymbol: string;
  quoteMint: string;
  quoteSymbol: string;
  baseOrganic: number;
  quoteOrganic: number;
  mcap: number;
  holders: number;
  launchpad: string | null;
  dev: string | null;
  createdAt: number | null; // unix ms
  hasCriticalWarnings: boolean;
  hasHighSupplyConcentration: boolean;
  hasHighSingleOwnership: boolean;
  quoteHasCriticalWarnings: boolean;
  poolType: string | null;
  priceChangePct: number;
  priceTrend: string | null;
}

export interface Candidate extends ScreenPool {
  score: number;
}

export interface ScreeningConfig {
  minFeeActiveTvlRatio: number;
  minTvl: number;
  maxTvl: number | null;
  minVolume: number;
  minOrganic: number;
  minQuoteOrganic: number;
  minHolders: number;
  minMcap: number;
  maxMcap: number;
  minBinStep: number;
  maxBinStep: number;
  maxVolatility: number; // Meteora volatility index ceiling (unitless ~0–10); caps hyper-volatile pools that wreck wide ranges
  blockedLaunchpads: string[];
  minTokenAgeHours: number | null;
  maxTokenAgeHours: number | null;
  timeframe: string;
  category: string;
  pageSize: number;
  solQuoteOnly: boolean; // keep only SOL-quoted pools (token_y = wSOL)
}

export const DEFAULT_SCREENING_CONFIG: ScreeningConfig = {
  minFeeActiveTvlRatio: 0.05,
  minTvl: 10_000,
  maxTvl: 150_000,
  minVolume: 500,
  minOrganic: 60,
  minQuoteOrganic: 60,
  minHolders: 500,
  minMcap: 150_000,
  maxMcap: 10_000_000,
  minBinStep: 80,
  maxBinStep: 125,
  maxVolatility: 6,
  blockedLaunchpads: [],
  minTokenAgeHours: null,
  maxTokenAgeHours: null,
  timeframe: "5m",
  category: "trending",
  pageSize: 50,
  solQuoteOnly: true,
};

/** Exclusion sets/predicates the orchestrator builds from the DB + open positions. */
export interface Exclusions {
  now: number;
  occupiedPools: Set<string>;
  occupiedMints: Set<string>;
  cooldownMints: Set<string>; // tokens on cooldown (per-token, not per-pool)
  /** Pools already on the watchlist — owned by the watchlist lane, so the
   *  screening lane must not surface (and thus never re-deploy) them. */
  watchlistPools: Set<string>;
  isBlacklisted: (mint: string) => boolean;
  isBlocklisted: (dev: string) => boolean;
}
