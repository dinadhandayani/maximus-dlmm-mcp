import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { getConfig } from "../db/repos/config.js";
import { getScreeningConfig } from "../db/repos/screeningConfig.js";
import { getWalletBalances } from "../chain/balances.js";
import { suggestSizing } from "../strategy/sizing.js";
import { suggestBins, type BinSuggestionConfig, type BinSuggestion } from "../strategy/bins.js";
import { enrichPvpRisk, type PvpRisk } from "./pvp.js";
import { enrichIndicators, type IndicatorResult } from "./indicators.js";
import type { CandleInterval } from "./candles.js";
import type { Preset } from "../strategy/indicators.js";
import { screenPools } from "./screen.js";
import type { Candidate } from "./types.js";

/** Normalize the config-stored interval string to a valid CandleInterval. */
function normalizeInterval(s: string): CandleInterval {
  switch (s) {
    case "5m": case "15m": case "1h": case "4h": return s;
    default: return "5m";
  }
}

/** One compact pool row for the screening prefetch bundle — the verbose
 *  `priceTrend` array and `score` are dropped; only the fields the cron runner
 *  (top-5-by-feeTvl selection) and the LLM judge actually use are kept.
 *  `suggestedBins` is the advisory volatility-scaled range (sol-side by default);
 *  the harness is free to override it when calling deploy_position.
 *  `pvpRisk` is an advisory symbol-conflict flag (present only on the top-K
 *  checked pools; undefined = not checked). The harness cross-checks rivals via
 *  gmgn-token — it is not a hard filter. */
export interface ScreeningContextPool {
  pool: string;
  baseMint: string;
  symbol: string;
  tvl: number;
  vol: number;
  feeTvl: number;
  fee24hUsd: number;
  volatility: number;
  binStep: number;
  mcap: number;
  holders: number;
  organic: number;
  quoteOrganic: number;
  priceChangePct: number;
  tokenAgeH: number | null;
  warnings: boolean;
  swaps: number;
  traders: number;
  suggestedBins: BinSuggestion;
  pvpRisk?: PvpRisk;
  indicators?: IndicatorResult;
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

function compact(
  p: Candidate,
  now: number,
  binCfg: BinSuggestionConfig,
  pvpMap?: Map<string, PvpRisk>,
  indMap?: Map<string, IndicatorResult>,
): ScreeningContextPool {
  return {
    pool: p.poolAddress,
    baseMint: p.baseMint,
    symbol: p.name,
    tvl: p.tvl,
    vol: p.volume,
    feeTvl: p.feeActiveTvlRatio,
    // fee_active_tvl_ratio is a PERCENT (3.02 = 3.02%/day) → daily fee USD = ratio/100 × TVL.
    fee24hUsd: Number.isFinite(p.feeActiveTvlRatio) ? (p.feeActiveTvlRatio / 100) * p.tvl : 0,
    volatility: p.volatility,
    binStep: p.binStep,
    mcap: p.mcap,
    holders: p.holders,
    organic: p.baseOrganic,
    quoteOrganic: p.quoteOrganic,
    priceChangePct: p.priceChangePct,
    tokenAgeH: p.createdAt ? Math.round((now - p.createdAt) / 3_600_000) : null,
    warnings:
      p.hasCriticalWarnings ||
      p.hasHighSupplyConcentration ||
      p.hasHighSingleOwnership ||
      p.quoteHasCriticalWarnings,
    swaps: p.swapCount,
    traders: p.uniqueTraders,
    // Advisory sol-side range scaled by the pool's volatility. The harness may
    // override freely; this is a starting point, not a constraint.
    suggestedBins: suggestBins(
      {
        volatility: p.volatility,
        binStep: p.binStep,
        side: "sol",
        priceChangePct: p.priceChangePct,
        priceTrend: (() => {
          if (!p.priceTrend) return undefined;
          if (Array.isArray(p.priceTrend)) return p.priceTrend as number[];
          try {
            return JSON.parse(p.priceTrend as string);
          } catch {
            return undefined;
          }
        })(),
      },
      binCfg,
    ),
    // Advisory PVP flag from the precomputed top-K map. Absent = not checked.
    pvpRisk: pvpMap?.get(p.poolAddress),
    // Advisory chart indicators from the precomputed top-K map. Absent = not checked.
    indicators: indMap?.get(p.poolAddress),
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

  // Advisory PVP check on the top-K candidates by score. Costs K Jupiter
  // searches (cached per symbol). Absent from the map = not checked.
  const pvpMap = await enrichPvpRisk(
    ctx,
    screened.candidates.map((c) => ({
      poolAddress: c.poolAddress,
      baseSymbol: c.baseSymbol,
      baseMint: c.baseMint,
      score: c.score,
    })),
  ).catch(() => new Map<string, PvpRisk>());

  // Advisory chart indicators on the top-K candidates (opt-in via config).
  // Costs K GeckoTerminal fetches. Absent from the map = not checked / disabled.
  const indMap = cfg.indicatorsEnabled
    ? await enrichIndicators(
        ctx,
        screened.candidates.map((c) => ({ poolAddress: c.poolAddress, score: c.score })),
        { rsiLength: cfg.rsiLength, rsiOversold: cfg.rsiOversold, rsiOverbought: cfg.rsiOverbought },
        cfg.indicatorPreset as Preset,
        { interval: normalizeInterval(cfg.indicatorInterval), limit: cfg.indicatorCandles },
      ).catch(() => new Map<string, IndicatorResult>())
    : new Map<string, IndicatorResult>();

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
    shortlist: screened.candidates.map((c) => compact(c, now, cfg, pvpMap, indMap)),
  };
}
