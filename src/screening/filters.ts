import type { Exclusions, ScreenPool, ScreeningConfig } from "./types.js";

function usableVolatility(n: number): boolean {
  return Number.isFinite(n) && n > 0;
}

function blockedLaunchpad(list: string[], launchpad: string | null): boolean {
  if (!launchpad) return false;
  return list.some((l) => l.toLowerCase() === launchpad.toLowerCase());
}

/**
 * Return a human-readable rejection reason, or null if the pool passes all hard
 * filters. Pure: every input is explicit (pool, config, exclusion sets).
 */
export function rejectReason(p: ScreenPool, cfg: ScreeningConfig, ex: Exclusions): string | null {
  // Safety flags
  if (p.hasHighSupplyConcentration) return "base token has high supply concentration";
  if (p.hasCriticalWarnings) return "base token has critical warnings";
  if (p.quoteHasCriticalWarnings) return "quote token has critical warnings";
  if (p.hasHighSingleOwnership) return "base token has high single ownership";
  if (p.poolType && p.poolType !== "dlmm") return `pool_type ${p.poolType} is not dlmm`;

  // Market cap
  if (!Number.isFinite(p.mcap) || p.mcap < cfg.minMcap) return `mcap ${p.mcap} below minMcap ${cfg.minMcap}`;
  if (!Number.isFinite(p.mcap) || p.mcap > cfg.maxMcap) return `mcap ${p.mcap} above maxMcap ${cfg.maxMcap}`;

  // Holders / volume / TVL
  if (!Number.isFinite(p.holders) || p.holders < cfg.minHolders) return `holders ${p.holders} below minHolders ${cfg.minHolders}`;
  if (!Number.isFinite(p.volume) || p.volume < cfg.minVolume) return `volume ${p.volume} below minVolume ${cfg.minVolume}`;
  if (!Number.isFinite(p.tvl) || p.tvl < cfg.minTvl) return `Total TVL ${p.tvl} below minTvl ${cfg.minTvl}`;
  if (!Number.isFinite(p.activeTvl) || p.activeTvl < cfg.minActiveTvl) return `Active TVL ${p.activeTvl} below minActiveTvl ${cfg.minActiveTvl}`;
  if (cfg.maxTvl != null && p.tvl > cfg.maxTvl) return `Total TVL ${p.tvl} above maxTvl ${cfg.maxTvl}`;

  // Trade activity (liveness) — reject thin/quiet pools even when $ volume clears
  if (!Number.isFinite(p.swapCount) || p.swapCount < cfg.minSwaps1h) return `swaps ${p.swapCount} below minSwaps1h ${cfg.minSwaps1h}`;
  if (!Number.isFinite(p.uniqueTraders) || p.uniqueTraders < cfg.minTraders1h) return `traders ${p.uniqueTraders} below minTraders1h ${cfg.minTraders1h}`;

  // Bin step
  if (!Number.isFinite(p.binStep) || p.binStep < cfg.minBinStep) return `bin_step ${p.binStep} below minBinStep ${cfg.minBinStep}`;
  if (p.binStep > cfg.maxBinStep) return `bin_step ${p.binStep} above maxBinStep ${cfg.maxBinStep}`;

  // Fee/active-TVL ratio
  if (!Number.isFinite(p.feeActiveTvlRatio) || p.feeActiveTvlRatio < cfg.minFeeActiveTvlRatio)
    return `fee/active-TVL ${p.feeActiveTvlRatio} below minFeeActiveTvlRatio ${cfg.minFeeActiveTvlRatio}`;

  // Volatility usable + ceiling (hyper-volatile pools wreck wide ranges / instant stop-out)
  if (!usableVolatility(p.volatility)) return `volatility ${p.volatility} is unusable`;
  if (p.volatility > cfg.maxVolatility) return `volatility ${p.volatility} above maxVolatility ${cfg.maxVolatility}`;

  // Organic scores
  if (!Number.isFinite(p.baseOrganic) || p.baseOrganic < cfg.minOrganic) return `base organic ${p.baseOrganic} below minOrganic ${cfg.minOrganic}`;
  if (!Number.isFinite(p.quoteOrganic) || p.quoteOrganic < cfg.minQuoteOrganic) return `quote organic ${p.quoteOrganic} below minQuoteOrganic ${cfg.minQuoteOrganic}`;

  // Blocked launchpad
  if (blockedLaunchpad(cfg.blockedLaunchpads, p.launchpad)) return `blocked launchpad (${p.launchpad})`;

  // Token age
  if (cfg.minTokenAgeHours != null) {
    const maxCreatedAt = ex.now - cfg.minTokenAgeHours * 3_600_000;
    if (p.createdAt == null || p.createdAt > maxCreatedAt) return `token age below minTokenAgeHours ${cfg.minTokenAgeHours}`;
  }
  if (cfg.maxTokenAgeHours != null) {
    const minCreatedAt = ex.now - cfg.maxTokenAgeHours * 3_600_000;
    if (p.createdAt == null || p.createdAt < minCreatedAt) return `token age above maxTokenAgeHours ${cfg.maxTokenAgeHours}`;
  }

  // Exclusions (state-dependent)
  if (ex.occupiedPools.has(p.poolAddress)) return "already have an open position in this pool";
  if (ex.occupiedMints.has(p.baseMint)) return "already holding this base token in another pool";
  if (ex.cooldownMints.has(p.baseMint)) return "token cooldown active";
  if (ex.watchlistPools.has(p.poolAddress)) return "on watchlist — owned by the watchlist lane";
  if (ex.isBlacklisted(p.baseMint)) return "token blacklisted";
  if (p.dev && ex.isBlocklisted(p.dev)) return "blocked deployer";

  return null;
}
