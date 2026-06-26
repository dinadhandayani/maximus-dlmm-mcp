/** A pool normalized from the Meteora Pool Discovery API into a flat value. */
export interface ScreenPool {
  poolAddress: string;
  name: string;
  tvl: number;
  activeTvl: number;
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
  swapCount: number; // trades in the screening timeframe (liveness proxy from Meteora)
  uniqueTraders: number; // distinct trader wallets in the screening timeframe
}

export interface Candidate extends ScreenPool {
  pvpRisk?: "none" | "high";
  pvpRivalMint?: string;
}

export interface ScreeningConfig {
  minFeeActiveTvlRatio: number;
  minTvl: number;
  maxTvl: number | null;
  minActiveTvl: number;
  minVolume: number;
  minOrganic: number;
  minQuoteOrganic: number;
  minHolders: number;
  minMcap: number;
  maxMcap: number;
  minBinStep: number;
  maxBinStep: number;
  maxVolatility: number; // Meteora volatility index ceiling (unitless ~0–10); caps hyper-volatile pools that wreck wide ranges
  minSwaps1h: number; // minimum trade count in the screening timeframe — rejects thin/quiet pools
  minTraders1h: number; // minimum distinct traders in the screening timeframe — rejects low-participation pools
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
  minActiveTvl: 5_000,
  minVolume: 500,
  minOrganic: 60,
  minQuoteOrganic: 60,
  minHolders: 500,
  minMcap: 150_000,
  maxMcap: 10_000_000,
  minBinStep: 80,
  maxBinStep: 125,
  maxVolatility: 6,
  minSwaps1h: 60,
  minTraders1h: 40,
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
