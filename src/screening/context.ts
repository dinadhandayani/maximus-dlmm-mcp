import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { getConfig } from "../db/repos/config.js";
import { getScreeningConfig } from "../db/repos/screeningConfig.js";
import { getWalletBalances } from "../chain/balances.js";
import { suggestSizing } from "../strategy/sizing.js";
import { suggestBins, type BinSuggestionConfig, type BinSuggestion } from "../strategy/bins.js";
import { screenPools } from "./screen.js";
import type { Candidate } from "./types.js";

/** One compact pool row for the screening prefetch bundle — the verbose
 *  `priceTrend` array and `score` are dropped; only the fields the cron runner
 *  (top-5-by-feeTvl selection) and the LLM judge actually use are kept.
 *  `suggestedBins` is the advisory volatility-scaled range (sol-side by default);
 *  the harness is free to override it when calling deploy_position. */
export interface ScreeningContextPool {
  pool: string;
  baseMint: string;
  symbol: string;
  tvl: number;
  vol: number;
  feeTvl: number;
  volatility: number;
  binStep: number;
  mcap: number;
  holders: number;
  priceChangePct: number;
  ageH: number | null;
  warnings: boolean;
  suggestedBins: BinSuggestion;
}

export interface ScreeningContext {
  wallet: { freeSol: number };
  sizing: {
    stage: number;
    mode: string;
    perPositionSol: number;
    caps: {
      maxWalletFraction: number;
      lowMcapThreshold: number;
      lowMcapMaxSol: number;
      maxPositionSol: number;
    };
  };
  gates: {
    minEntryVol24hUsd: number;
    minEntryDailyYieldPct: number;
    slPct: number;
    oorWaitMin: number;
  };
  shortlist: ScreeningContextPool[];
}

function compact(p: Candidate, now: number, binCfg: BinSuggestionConfig): ScreeningContextPool {
  return {
    pool: p.poolAddress,
    baseMint: p.baseMint,
    symbol: p.name,
    tvl: p.tvl,
    vol: p.volume,
    feeTvl: p.feeActiveTvlRatio,
    volatility: p.volatility,
    binStep: p.binStep,
    mcap: p.mcap,
    holders: p.holders,
    priceChangePct: p.priceChangePct,
    ageH: p.createdAt ? Math.round((now - p.createdAt) / 3_600_000) : null,
    warnings:
      p.hasCriticalWarnings ||
      p.hasHighSupplyConcentration ||
      p.hasHighSingleOwnership ||
      p.quoteHasCriticalWarnings,
    // Advisory sol-side range scaled by the pool's volatility. The harness may
    // override freely; this is a starting point, not a constraint.
    suggestedBins: suggestBins(
      { volatility: p.volatility, binStep: p.binStep, side: "sol" },
      binCfg,
    ),
  };
}

export interface ScreeningContextOptions {
  limit?: number;
  now?: number;
}

/**
 * One-shot screening prefetch bundle for the cron runner: wallet free SOL,
 * sizing + caps, the active entry/guardian gate thresholds, and a compact ranked
 * pool shortlist. Replaces the get_wallet_balance + get_sizing + get_config +
 * screen_pools round-trip the harness used to make inside the LLM. Wallet read
 * is fail-safe (failure → 0 free SOL); the shortlist already excludes held /
 * cooldown / blacklisted pools via screenPools.
 */
export async function buildScreeningContext(
  ctx: ChainContext,
  db: Database,
  opts: ScreeningContextOptions = {},
): Promise<ScreeningContext> {
  const now = opts.now ?? Date.now();
  const cfg = getConfig(db);
  const scfg = getScreeningConfig(db);

  let freeSol = 0;
  try {
    freeSol = (await getWalletBalances(ctx)).solBalance;
  } catch {
    freeSol = 0;
  }

  const sizing = suggestSizing(freeSol, cfg);
  const screened = await screenPools(ctx, db, { limit: opts.limit, config: scfg, now });

  return {
    wallet: { freeSol },
    sizing: {
      stage: sizing.stage,
      mode: sizing.mode,
      perPositionSol: sizing.perPositionSol,
      caps: {
        maxWalletFraction: cfg.maxWalletFraction,
        lowMcapThreshold: cfg.lowMcapThreshold,
        lowMcapMaxSol: cfg.lowMcapMaxSol,
        maxPositionSol: cfg.maxPositionSol,
      },
    },
    gates: {
      minEntryVol24hUsd: cfg.minEntryVol24hUsd,
      minEntryDailyYieldPct: cfg.minEntryDailyYieldPct,
      slPct: cfg.slPct,
      oorWaitMin: cfg.oorWaitMinutes,
    },
    shortlist: screened.candidates.map((c) => compact(c, now, cfg)),
  };
}
