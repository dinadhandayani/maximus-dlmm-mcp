import type { RuntimeConfig } from "../db/repos/config.js";

/** The slice of runtime config the bin-suggestion logic reads. */
export type BinSuggestionConfig = Pick<
  RuntimeConfig,
  "minBins" | "maxBins" | "volatilitySaturation"
>;

export type BinSide = "sol" | "token";

export interface BinSuggestionInput {
  /** Meteora's unitless ~0-10 volatility index (raw pool value). */
  volatility: number;
  /** The pool's binStep, used only to estimate price coverage for the harness. */
  binStep: number;
  /** sol → place bids below the active bin (binsAbove forced 0); token → asks above (binsBelow forced 0). */
  side: BinSide;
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
 * Advisory bin range for a candidate pool, scaled by its volatility. Pure: same
 * inputs → same output, no I/O. Mirrors the `min + (vol/sat)*(max-min)` shape
 * proven in the Meridian reference, with `volatilitySaturation` (default 5) as
 * the high-volatility anchor where the range reaches `maxBins`.
 *
 * Volatility that is missing/non-finite/non-positive is fail-safe: the minimum
 * range is returned (this is advisory context, not a deploy refusal — the harness
 * still decides). Side is enforced at suggestion level: SOL-only never suggests
 * bins above the active bin (which would misplace quote liquidity); token-side
 * mirrors that below.
 */
export function suggestBins(input: BinSuggestionInput, cfg: BinSuggestionConfig): BinSuggestion {
  const { volatility, binStep, side } = input;
  const usable = Number.isFinite(volatility) && volatility > 0;
  const t = usable ? Math.min(1, volatility / cfg.volatilitySaturation) : 0;
  const span = Math.round(cfg.minBins + t * (cfg.maxBins - cfg.minBins));
  const bins = Math.max(cfg.minBins, Math.min(cfg.maxBins, span));

  const isToken = side === "token";
  const binsBelow = isToken ? 0 : bins;
  const binsAbove = isToken ? bins : 0;
  const lowerPct = estimateCoveragePct(binsBelow, binStep, false);
  const upperPct = estimateCoveragePct(binsAbove, binStep, true);
  const coveragePct = Math.abs(isToken ? upperPct : lowerPct);

  const basis = usable
    ? `vol=${volatility.toFixed(2)} → ${bins}/${cfg.maxBins} bins (${side}-side)`
    : `vol unusable (${volatility}) → minimum ${cfg.minBins} bins (${side}-side)`;

  return { binsBelow, binsAbove, lowerPct, upperPct, basis, coveragePct };
}
