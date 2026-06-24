import type { ChainContext } from "../chain/context.js";

/** One OHLCV candle (all numeric; volume in base units). */
export interface Candle {
  time: number; // unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** GeckoTerminal API base (public, no key). */
const GECKO_BASE = "https://api.geckoterminal.com/api/v2";

/** Supported candle intervals. */
export type CandleInterval = "5m" | "15m" | "1h" | "4h";

/** Maps an interval to a GeckoTerminal OHLCV endpoint + aggregate value. */
function intervalConfig(interval: CandleInterval): { endpoint: string; aggregate: number } {
  switch (interval) {
    case "5m":   return { endpoint: "minute", aggregate: 5 };
    case "15m":  return { endpoint: "minute", aggregate: 15 };
    case "1h":   return { endpoint: "hour", aggregate: 1 };
    case "4h":   return { endpoint: "hour", aggregate: 4 };
  }
}

/** In-process TTL cache for GeckoTerminal OHLCV fetches, keyed by `pool|interval|aggregate`.
 *  Mirrors the feeMetrics cache pattern: caches both hits and misses so a flaky
 *  endpoint isn't hammered on repeated calls within a screening cycle. */
const candleCache = new Map<string, { candles: Candle[]; expiresAt: number }>();
const DEFAULT_TTL_MS = 60_000;

/** Test hook: clear the cache between tests. */
export function _clearCandleCache(): void {
  candleCache.clear();
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Fetch OHLCV candles for a Solana pool via GeckoTerminal's public OHLCV API.
 * Returns candles sorted oldest → newest (so closes[length-1] is the latest).
 * Fail-safe: any error or empty response returns []. Never throws — callers
 * (indicator compute) treat [] as "insufficient data" and return null signals.
 *
 * @param interval "5m" (default), "15m", "1h", or "4h" — translates to the
 *   appropriate GeckoTerminal OHLCV endpoint (/ohlcv/minute or /ohlcv/hour).
 *   Use "1h" for trend-structure analysis (descending peaks, multi-cycle
 *   pump-dump detection) over a 24-72h+ window.
 * @param limit max candles to fetch (default 298)
 */
export async function getCandles(
  ctx: ChainContext,
  poolAddress: string,
  opts: { interval?: CandleInterval; limit?: number; ttlMs?: number } = {},
): Promise<Candle[]> {
  const interval = opts.interval ?? "5m";
  const limit = opts.limit ?? 298;
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const { endpoint, aggregate } = intervalConfig(interval);
  const key = `${poolAddress}|${endpoint}|${aggregate}|${limit}`;

  const now = Date.now();
  const cached = candleCache.get(key);
  if (cached && cached.expiresAt > now) return cached.candles;

  let candles: Candle[] = [];
  try {
    const url = `${GECKO_BASE}/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/${endpoint}?aggregate=${aggregate}&limit=${limit}`;
    const res = await ctx.fetchImpl(url);
    if (res.ok) {
      const body = (await res.json()) as {
        data?: { attributes?: { ohlcv_list?: unknown[] } };
      };
      const raw = body?.data?.attributes?.ohlcv_list;
      if (Array.isArray(raw)) {
        candles = raw
          .map((row): Candle | null => {
            if (!Array.isArray(row) || row.length < 6) return null;
            const c: Candle = {
              time: num(row[0]),
              open: num(row[1]),
              high: num(row[2]),
              low: num(row[3]),
              close: num(row[4]),
              volume: num(row[5]),
            };
            return Number.isFinite(c.close) && c.close > 0 ? c : null;
          })
          .filter((c): c is Candle => c !== null)
          .sort((a, b) => a.time - b.time); // oldest → newest
      }
    }
  } catch {
    candles = [];
  }

  candleCache.set(key, { candles, expiresAt: now + ttlMs });
  return candles;
}
