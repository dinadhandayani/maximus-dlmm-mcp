import type { ChainContext } from "../chain/context.js";
import { getCandles, type CandleInterval } from "./candles.js";
import {
  buildSignal,
  evaluatePreset,
  type IndicatorConfig,
  type IndicatorSignal,
  type Preset,
} from "../strategy/indicators.js";

/**
 * Chart-indicator enrichment for the screening shortlist. Fetches candle data
 * for the top-K pools (by score), computes RSI / Supertrend / Bollinger /
 * Fibonacci, and evaluates the entry preset. Mirrors the enrichPvpRisk pattern:
 * returns a Map keyed by poolAddress — only the top-K appear; absent means
 * "not checked" (low priority pool). Advisory only; the harness decides.
 */

export interface IndicatorResult {
  signal: IndicatorSignal;
  entry: { preset: Preset; confirmed: boolean; reason: string };
}

/** Only the top-K pools by score are checked (each costs one GeckoTerminal fetch). */
const INDICATOR_TOP_POOLS = 3;

/**
 * Enrich the top-K pools with indicator signals + preset evaluation.
 * @param cfg  rsiLength / rsiOversold / rsiOverbought thresholds
 * @param preset entry preset to evaluate (default "supertrend_break")
 */
export async function enrichIndicators(
  ctx: ChainContext,
  pools: Array<{ poolAddress: string; score: number }>,
  cfg: IndicatorConfig,
  preset: Preset,
  opts: { interval?: CandleInterval; limit?: number; topK?: number } = {},
): Promise<Map<string, IndicatorResult>> {
  const out = new Map<string, IndicatorResult>();
  const interval = opts.interval ?? "5m";
  const limit = opts.limit ?? 298;
  const topK = opts.topK ?? INDICATOR_TOP_POOLS;

  const top = [...pools].sort((a, b) => b.score - a.score).slice(0, topK);
  if (top.length === 0) return out;

  await Promise.all(
    top.map(async (p) => {
      let candles;
      try {
        candles = await getCandles(ctx, p.poolAddress, { interval, limit });
      } catch {
        return; // fail-safe: skip this pool
      }
      if (!candles || candles.length === 0) return;

      const signal = buildSignal(candles, cfg);
      const result = evaluatePreset("entry", preset, signal, cfg);
      out.set(p.poolAddress, { signal, entry: { preset, ...result } });
    }),
  );

  return out;
}
