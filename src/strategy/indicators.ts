import type { Candle } from "../screening/candles.js";

/**
 * Pure technical-indicator computations + preset evaluator. No I/O, fully
 * unit-testable. Ported from Meridian's `tools/chart-indicators.js` preset
 * logic; indicator math implemented locally (Meridian computed server-side via
 * its own API — Maximus computes here from candle data).
 *
 * Convention: every fn returns `null` when data is insufficient (too few
 * candles, non-finite inputs). Callers treat null as "no signal" — never throw.
 */

// ── Config ──────────────────────────────────────────────────────────────────

export interface IndicatorConfig {
  rsiLength: number;
  rsiOversold: number;
  rsiOverbought: number;
}

/** Default params (mirror Meridian config). */
export const DEFAULT_RSI_LENGTH = 2;
export const DEFAULT_RSI_OVERSOLD = 30;
export const DEFAULT_RSI_OVERBOUGHT = 80;
const SUPERTREND_LENGTH = 10;
const SUPERTREND_MULTIPLIER = 3;
const BB_LENGTH = 20;
const BB_STD_DEV = 2;

// ── Indicator: RSI (Wilder's smoothing) ─────────────────────────────────────

export function computeRsi(closes: number[], length: number = DEFAULT_RSI_LENGTH): number | null {
  if (!Array.isArray(closes) || closes.length < length + 1 || length < 1) return null;
  const n = length;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gain += diff;
    else loss -= diff;
  }
  let avgGain = gain / n;
  let avgLoss = loss / n;
  // Wilder smoothing for the remainder
  for (let i = n + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (n - 1) + g) / n;
    avgLoss = (avgLoss * (n - 1) + l) / n;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

// ── Indicator: Bollinger Bands ──────────────────────────────────────────────

export interface BollingerBands {
  lower: number;
  middle: number;
  upper: number;
}

export function computeBollinger(
  closes: number[],
  length: number = BB_LENGTH,
  stdDev: number = BB_STD_DEV,
): BollingerBands | null {
  if (!Array.isArray(closes) || closes.length < length) return null;
  const slice = closes.slice(-length);
  const middle = slice.reduce((a, b) => a + b, 0) / length;
  const variance = slice.reduce((a, b) => a + (b - middle) ** 2, 0) / length;
  const sd = Math.sqrt(variance);
  return { lower: middle - stdDev * sd, middle, upper: middle + stdDev * sd };
}

// ── Indicator: Supertrend ───────────────────────────────────────────────────

export interface SupertrendResult {
  value: number;
  direction: "bullish" | "bearish";
  breakUp: boolean; // direction flipped bullish on the last candle
  breakDown: boolean; // direction flipped bearish on the last candle
}

/**
 * Supertrend indicator. Uses ATR (Wilder) over `length` periods with `multiplier`
 * band. Returns the final band value + direction + whether the last candle
 * caused a flip. Requires at least `length + 1` candles.
 */
export function computeSupertrend(
  candles: Candle[],
  length: number = SUPERTREND_LENGTH,
  multiplier: number = SUPERTREND_MULTIPLIER,
): SupertrendResult | null {
  if (!Array.isArray(candles) || candles.length < length + 1) return null;

  // True Range series
  const trs: number[] = [];
  for (let i = 0; i < candles.length; i++) {
    if (i === 0) {
      trs.push(candles[i].high - candles[i].low);
    } else {
      const h = candles[i].high;
      const l = candles[i].low;
      const pc = candles[i - 1].close;
      trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    }
  }

  // Wilder ATR
  const atr: number[] = [];
  let prevAtr = 0;
  for (let i = 0; i < trs.length; i++) {
    if (i < length) {
      prevAtr += trs[i];
      if (i === length - 1) {
        prevAtr /= length;
        atr.push(prevAtr);
      }
      continue;
    }
    prevAtr = (prevAtr * (length - 1) + trs[i]) / length;
    atr.push(prevAtr);
  }
  // atr now has entries from index (length-1) of candles onward.
  if (atr.length === 0) return null;

  // Walk forward computing final upper/lower bands + trend
  let finalUpper = 0;
  let lower = 0;
  let trend: 1 | -1 = 1; // 1 = up (bullish), -1 = down (bearish)
  let prevUpper = 0;
  let prevLower = 0;
  let prevTrend: 1 | -1 = 1;
  const candleOffset = length - 1;

  for (let i = 0; i < atr.length; i++) {
    const c = candles[candleOffset + i];
    const hl2 = (c.high + c.low) / 2;
    const basicUpper = hl2 + multiplier * atr[i];
    const basicLower = hl2 - multiplier * atr[i];

    if (i === 0) {
      finalUpper = basicUpper;
      lower = basicLower;
      // initial trend from close vs hl2
      trend = c.close >= hl2 ? 1 : -1;
    } else {
      // close-used trailing
      const prevClose = candles[candleOffset + i - 1].close;
      finalUpper = basicUpper <= prevUpper || prevClose > prevUpper ? basicUpper : prevUpper;
      lower = basicLower >= prevLower || prevClose < prevLower ? basicLower : prevLower;
      if (trend === 1 && c.close <= prevLower) trend = -1;
      else if (trend === -1 && c.close >= prevUpper) trend = 1;
    }
    prevUpper = finalUpper;
    prevLower = lower;
    if (i === atr.length - 2) prevTrend = trend; // remember second-to-last for break detection
  }

  const direction = trend === 1 ? "bullish" : "bearish";
  const value = direction === "bullish" ? lower : finalUpper;
  const breakUp = direction === "bullish" && prevTrend === -1;
  const breakDown = direction === "bearish" && prevTrend === 1;
  return { value, direction, breakUp, breakDown };
}

// ── Indicator: Fibonacci retracement ────────────────────────────────────────

export interface FibonacciLevels {
  "0.5": number;
  "0.618": number;
  "0.786": number;
}

/** Fibonacci retracement levels from the swing high/low over the lookback window. */
export function computeFibonacci(candles: Candle[], lookback?: number): FibonacciLevels | null {
  if (!Array.isArray(candles) || candles.length < 2) return null;
  const slice = lookback && lookback > 1 ? candles.slice(-lookback) : candles;
  let high = -Infinity;
  let low = Infinity;
  for (const c of slice) {
    if (c.high > high) high = c.high;
    if (c.low < low) low = c.low;
  }
  if (!Number.isFinite(high) || !Number.isFinite(low) || high === low) return null;
  const range = high - low;
  // Retracement levels measured from the high (price pulling back down).
  return {
    "0.5": high - range * 0.5,
    "0.618": high - range * 0.618,
    "0.786": high - range * 0.786,
  };
}

// ── Signal assembly ─────────────────────────────────────────────────────────

export interface IndicatorSignal {
  close: number | null;
  previousClose: number | null;
  rsi: number | null;
  bollinger: BollingerBands | null;
  supertrend: SupertrendResult | null;
  fibonacci: FibonacciLevels | null;
}

/** Compute all four indicators from a candle array + assemble the signal object. */
export function buildSignal(candles: Candle[], cfg: IndicatorConfig): IndicatorSignal {
  if (!Array.isArray(candles) || candles.length === 0) {
    return { close: null, previousClose: null, rsi: null, bollinger: null, supertrend: null, fibonacci: null };
  }
  const closes = candles.map((c) => c.close);
  return {
    close: closes[closes.length - 1] ?? null,
    previousClose: closes.length > 1 ? closes[closes.length - 2] : null,
    rsi: computeRsi(closes, cfg.rsiLength),
    bollinger: computeBollinger(closes),
    supertrend: computeSupertrend(candles),
    fibonacci: computeFibonacci(candles),
  };
}

// ── Preset evaluator (ported from Meridian evaluatePreset) ──────────────────

export type Preset =
  | "supertrend_break"
  | "rsi_reversal"
  | "bollinger_reversion"
  | "rsi_plus_supertrend"
  | "supertrend_or_rsi"
  | "bb_plus_rsi"
  | "fibo_reclaim"
  | "fibo_reject";

export interface PresetResult {
  confirmed: boolean;
  reason: string;
}

function crossedUp(prev: number | null, curr: number | null, level: number | null): boolean {
  return level != null && curr != null && prev != null && prev < level && curr >= level;
}
function crossedDown(prev: number | null, curr: number | null, level: number | null): boolean {
  return level != null && curr != null && prev != null && prev > level && curr <= level;
}

/**
 * Evaluate an entry/exit preset against an indicator signal. Pure: same inputs →
 * same output. Ported from Meridian's evaluatePreset (tools/chart-indicators.js).
 * Fail-safe: a signal with null fields cannot confirm a preset (returns false).
 */
export function evaluatePreset(
  side: "entry" | "exit",
  preset: Preset,
  s: IndicatorSignal,
  cfg: IndicatorConfig,
): PresetResult {
  const close = s.close;
  const prevClose = s.previousClose;
  const rsi = s.rsi;
  const lower = s.bollinger?.lower ?? null;
  const upper = s.bollinger?.upper ?? null;
  const st = s.supertrend;
  const isBullish = st?.direction === "bullish";
  const isBearish = st?.direction === "bearish";
  const fib50 = s.fibonacci?.["0.5"] ?? null;
  const fib618 = s.fibonacci?.["0.618"] ?? null;
  const fib786 = s.fibonacci?.["0.786"] ?? null;

  switch (preset) {
    case "supertrend_break":
      return side === "entry"
        ? {
            confirmed: !!st?.breakUp || (isBullish && close != null && st?.value != null && close >= st.value),
            reason: st?.breakUp ? "Supertrend flipped bullish" : isBullish ? "Price above bullish Supertrend" : "Supertrend not bullish",
          }
        : {
            confirmed: !!st?.breakDown || (isBearish && close != null && st?.value != null && close <= st.value),
            reason: st?.breakDown ? "Supertrend flipped bearish" : isBearish ? "Price below bearish Supertrend" : "Supertrend not bearish",
          };
    case "rsi_reversal":
      return side === "entry"
        ? { confirmed: rsi != null && rsi <= cfg.rsiOversold, reason: `RSI ${rsi ?? "n/a"} <= oversold ${cfg.rsiOversold}` }
        : { confirmed: rsi != null && rsi >= cfg.rsiOverbought, reason: `RSI ${rsi ?? "n/a"} >= overbought ${cfg.rsiOverbought}` };
    case "bollinger_reversion":
      return side === "entry"
        ? { confirmed: close != null && lower != null && close <= lower, reason: `Close ${close ?? "n/a"} <= lower band ${lower ?? "n/a"}` }
        : { confirmed: close != null && upper != null && close >= upper, reason: `Close ${close ?? "n/a"} >= upper band ${upper ?? "n/a"}` };
    case "rsi_plus_supertrend":
      return side === "entry"
        ? {
            confirmed: rsi != null && rsi <= cfg.rsiOversold && (!!st?.breakUp || isBullish),
            reason: "RSI oversold with bullish Supertrend context",
          }
        : {
            confirmed: rsi != null && rsi >= cfg.rsiOverbought && (!!st?.breakDown || isBearish),
            reason: "RSI overbought with bearish Supertrend context",
          };
    case "supertrend_or_rsi":
      return side === "entry"
        ? {
            confirmed:
              !!st?.breakUp ||
              (isBullish && close != null && st?.value != null && close >= st.value) ||
              (rsi != null && rsi <= cfg.rsiOversold),
            reason: "Supertrend bullish OR RSI oversold",
          }
        : {
            confirmed:
              !!st?.breakDown ||
              (isBearish && close != null && st?.value != null && close <= st.value) ||
              (rsi != null && rsi >= cfg.rsiOverbought),
            reason: "Supertrend bearish OR RSI overbought",
          };
    case "bb_plus_rsi":
      return side === "entry"
        ? {
            confirmed: close != null && lower != null && close <= lower && rsi != null && rsi <= cfg.rsiOversold,
            reason: "Close at/below lower band with RSI oversold",
          }
        : {
            confirmed: close != null && upper != null && close >= upper && rsi != null && rsi >= cfg.rsiOverbought,
            reason: "Close at/above upper band with RSI overbought",
          };
    case "fibo_reclaim":
      return side === "entry"
        ? {
            confirmed: crossedUp(prevClose, close, fib618) || crossedUp(prevClose, close, fib50) || crossedUp(prevClose, close, fib786),
            reason: "Price reclaimed a key Fibonacci level",
          }
        : {
            confirmed: crossedUp(prevClose, close, fib618) || crossedUp(prevClose, close, fib50),
            reason: "Price reclaimed a key Fibonacci level upward",
          };
    case "fibo_reject":
      return side === "entry"
        ? {
            confirmed: crossedDown(prevClose, close, fib618) || crossedDown(prevClose, close, fib50),
            reason: "Price rejected from a key Fibonacci level",
          }
        : {
            confirmed: crossedDown(prevClose, close, fib618) || crossedDown(prevClose, close, fib50) || crossedDown(prevClose, close, fib786),
            reason: "Price rejected below a key Fibonacci level",
          };
    default:
      return { confirmed: false, reason: `Unknown preset ${preset}` };
  }
}
