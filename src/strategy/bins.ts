import type { RuntimeConfig } from "../db/repos/config.js";

/** The slice of runtime config the bin-suggestion logic reads. */
export type BinSuggestionConfig = Pick<
  RuntimeConfig,
  "minBins" | "maxBins" | "volatilitySaturation"
>;

export type BinSide = "sol" | "token";

/** Price regime classification for adaptive bin positioning. */
export type PriceRegime = "trending-up" | "dumping" | "ranging" | "unknown";

export interface BinSuggestionInput {
  /** Meteora's unitless ~0-10 volatility index (raw pool value). */
  volatility: number;
  /** The pool's binStep, used only to estimate price coverage for the harness. */
  binStep: number;
  /** sol → place bids below the active bin (binsAbove forced 0); token → asks above (binsBelow forced 0). */
  side: BinSide;
  /** 24h price change % for regime classification. */
  priceChangePct: number;
  /** Price trend array for regime detection (optional, improves accuracy). */
  priceTrend?: number[];
}

export interface BinOption {
  binsBelow: number;
  binsAbove: number;
  /** Rationale for this option. */
  reason: string;
}

export interface BinSuggestion {
  binsBelow: number;
  binsAbove: number;
  /** Estimated price coverage % the suggested range spans (negative for sol, positive for token).
   *  Approximation via binStep for harness context only — the SDK resolves true bins at deploy. */
  lowerPct: number;
  upperPct: number;
  /** Short rationale for the harness/audit trail. */
  basis: string;
  /** |coverage|, a convenience for UI/debug. */
  coveragePct: number;
  /** Hybrid expansion: regime classification and alternatives. */
  regime: PriceRegime;
  /** Alternative bin options for different scenarios (LLM can override based on thesis). */
  alternatives: Record<string, BinOption>;
  /** Code's recommendation based on regime (LLM may override). */
  recommendation: string;
}

/**
 * Estimate the price move a given bin count covers at a binStep. DLMM bins are
 * spaced by a factor of (1 + binStep/10_000) per bin, so N bins below the active
 * price cover ~((1+f)^-N − 1) of downside. Returns a percent (negative below).
 */
export function estimateCoveragePct(bins: number, binStep: number, above: boolean): number {
  if (bins <= 0 || !(binStep > 0)) return 0;
  const f = 1 + binStep / 10_000;
  const r = above ? Math.pow(f, bins) - 1 : Math.pow(f, -bins) - 1;
  return r * 100;
}

/**
 * Classify price regime based on 24h change and trend array.
 * Trend array is most-recent-first (index 0 = latest candle).
 */
export function classifyRegime(priceChangePct: number, priceTrend?: number[]): PriceRegime {
  const up = priceChangePct >= 5;
  const down = priceChangePct <= -5;

  if (priceTrend && priceTrend.length >= 4) {
    // Check trend direction: count how many of recent 4 are up vs down
    // priceTrend is recent-first, so we compare each element with the NEXT (older) one
    const recent = priceTrend.slice(0, 4);
    let ups = 0;
    let downs = 0;
    for (let i = 0; i < recent.length - 1; i++) {
      const current = recent[i];     // newer price
      const older = recent[i + 1];   // older price
      const goingUp = current > older;  // price went up over time
      const goingDown = current < older; // price went down over time
      if (goingUp) ups++;
      if (goingDown) downs++;
    }
    // Need majority of 3 comparisons (skip index 0)
    if (ups >= 2) return "trending-up";
    if (downs >= 2) return "dumping";
  }

  if (up) return "trending-up";
  if (down) return "dumping";
  return "ranging";
}

/**
 * Calculate bin count from volatility, capped by min/max config.
 */
function calcBinsFromVolatility(volatility: number, cfg: BinSuggestionConfig): number {
  const usable = Number.isFinite(volatility) && volatility > 0;
  const t = usable ? Math.min(1, volatility / cfg.volatilitySaturation) : 0;
  const span = Math.round(cfg.minBins + t * (cfg.maxBins - cfg.minBins));
  return Math.max(cfg.minBins, Math.min(cfg.maxBins, span));
}

/**
 * Advisory bin range for a candidate pool, scaled by its volatility.
 *
 * HYBRID APPROACH:
 * - Code calculates volatility-based bin counts
 * - Code classifies regime (trending/dumping/ranging)
 * - Code provides multiple options for different scenarios
 * - LLM chooses based on thesis/narrative context
 *
 * Pure: same inputs → same output, no I/O. Mirrors the
 * `min + (vol/sat)*(max-min)` shape proven in the Meridian reference,
 * with `volatilitySaturation` (default 5) as the high-volatility anchor where
 * the range reaches `maxBins`.
 *
 * Volatility that is missing/non-finite/non-positive is fail-safe: the minimum
 * range is returned (this is advisory context, not a deploy refusal — the harness
 * still decides). Side is enforced at suggestion level: SOL-only never suggests
 * bins above the active bin (which would misplace quote liquidity); token-side
 * mirrors that below.
 */
export function suggestBins(input: BinSuggestionInput, cfg: BinSuggestionConfig): BinSuggestion {
  const { volatility, binStep, side, priceChangePct, priceTrend } = input;

  // Classify regime
  const regime = classifyRegime(priceChangePct, priceTrend);

  // Calculate base bin count from volatility
  const baseBins = calcBinsFromVolatility(volatility, cfg);
  const isToken = side === "token";

  // Calculate alternatives based on regime
  let conservative: BinOption;
  let momentum: BinOption;
  let balanced: BinOption;

  if (regime === "trending-up") {
    // Pump scenario: weight above
    conservative = {
      binsBelow: Math.round(baseBins * 0.4),
      binsAbove: Math.round(baseBins * 0.6),
      reason: "Balanced for trending — capture upside with downside buffer",
    };
    momentum = {
      binsBelow: Math.round(baseBins * 0.3),
      binsAbove: Math.round(baseBins * 0.7),
      reason: "Above-weighted for strong pump — prioritize active price capture",
    };
    balanced = {
      binsBelow: Math.round(baseBins * 0.5),
      binsAbove: Math.round(baseBins * 0.5),
      reason: "50/50 split — neutral positioning",
    };
  } else if (regime === "dumping") {
    // Dump scenario: weight below
    conservative = {
      binsBelow: Math.round(baseBins * 0.6),
      binsAbove: Math.round(baseBins * 0.4),
      reason: "Below-weighted for dump — catch bounces",
    };
    momentum = {
      binsBelow: Math.round(baseBins * 0.7),
      binsAbove: Math.round(baseBins * 0.3),
      reason: "Heavy below-weight — expecting continued downside",
    };
    balanced = {
      binsBelow: Math.round(baseBins * 0.5),
      binsAbove: Math.round(baseBins * 0.5),
      reason: "50/50 split — neutral positioning",
    };
  } else {
    // Ranging: balanced
    conservative = {
      binsBelow: Math.round(baseBins * 0.5),
      binsAbove: Math.round(baseBins * 0.5),
      reason: "Balanced for ranging — equal coverage",
    };
    momentum = {
      binsBelow: Math.round(baseBins * 0.4),
      binsAbove: Math.round(baseBins * 0.6),
      reason: "Slight above-weight for upside breakout",
    };
    balanced = {
      binsBelow: Math.round(baseBins * 0.5),
      binsAbove: Math.round(baseBins * 0.5),
      reason: "50/50 split — neutral positioning",
    };
  }

  // Select default based on regime
  let selected: BinOption;
  let recommendation: string;

  switch (regime) {
    case "trending-up":
      selected = momentum;
      recommendation = "momentum";
      break;
    case "dumping":
      selected = conservative;
      recommendation = "conservative";
      break;
    default:
      selected = balanced;
      recommendation = "balanced";
  }

  // SOL-side or token-side hard constraint
  // Token-side: all bins above active bin
  // SOL-side: all bins below active bin
  if (isToken) {
    conservative.binsBelow = 0;
    conservative.binsAbove = baseBins;
    momentum.binsBelow = 0;
    momentum.binsAbove = baseBins;
    balanced.binsBelow = 0;
    balanced.binsAbove = baseBins;
  } else {
    // SOL-side: force all bins below
    conservative.binsBelow = baseBins;
    conservative.binsAbove = 0;
    momentum.binsBelow = baseBins;
    momentum.binsAbove = 0;
    balanced.binsBelow = baseBins;
    balanced.binsAbove = 0;
  }

  // Apply side constraint to selected
  const binsBelow = isToken ? 0 : selected.binsBelow;
  const binsAbove = isToken ? selected.binsAbove : selected.binsAbove;

  const lowerPct = estimateCoveragePct(binsBelow, binStep, false);
  const upperPct = estimateCoveragePct(binsAbove, binStep, true);
  const coveragePct = Math.abs(isToken ? upperPct : lowerPct);

  const usable = Number.isFinite(volatility) && volatility > 0;
  const basis = usable
    ? `vol=${volatility.toFixed(2)}, regime=${regime} → ${binsBelow}/${binsAbove} (${recommendation})`
    : `vol unusable (${volatility}) → minimum ${cfg.minBins} bins (${side}-side)`;

  return {
    binsBelow,
    binsAbove,
    lowerPct,
    upperPct,
    basis,
    coveragePct,
    regime,
    alternatives: {
      conservative: isToken
        ? { binsBelow: 0, binsAbove: baseBins, reason: "Token-side only" }
        : conservative,
      momentum: isToken
        ? { binsBelow: 0, binsAbove: baseBins, reason: "Token-side only" }
        : momentum,
      balanced: isToken
        ? { binsBelow: 0, binsAbove: baseBins, reason: "Token-side only" }
        : balanced,
    },
    recommendation,
  };
}
