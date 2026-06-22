import type { ChainContext } from "../chain/context.js";
import { getTokenInfo, type TokenInfo } from "./token.js";

/**
 * PVP (symbol-conflict) detection: flags pools whose base token shares an exact
 * symbol with another token that has real market presence (liquidity + holders).
 * Copycat tokens that ride a viral name, or genuine symbol collisions, dilute
 * attention and liquidity — a known pump-and-dump / confusion pattern.
 *
 * Advisory only: surfaced as a flag on the screening_context shortlist for the
 * harness to cross-check (e.g. via gmgn-token on the rival). Not a hard filter —
 * a dominant token can legitimately share a symbol with a dead rival.
 */

/** A rival token with the same symbol and significant market presence. */
export interface PvpRival {
  mint: string;
  name: string;
  liquidity: number;
  holders: number;
  mcap: number | null;
}

/** PVP risk assessment for one pool. `rival` is null when risk === "none". */
export interface PvpRisk {
  risk: "none" | "high";
  symbol: string;
  rival: PvpRival | null;
}

/** Rival must clear this holder count to count as a real conflict (not dust). */
const PVP_MIN_RIVAL_HOLDERS = 500;
/** Only the top-K pools by score are checked (each costs one Jupiter search). */
const PVP_TOP_POOLS = 3;

function normalizeSymbol(s: string): string {
  return String(s ?? "").trim().toUpperCase();
}

/**
 * Detect PVP symbol conflict for one pool by searching Jupiter for same-symbol
 * tokens. Returns the strongest rival (by liquidity) that clears the holder
 * threshold, or `{risk:"none"}` when no real rival exists. Fail-safe: a search
 * error returns "none" (never blocks screening).
 */
export async function detectPvpRisk(
  ctx: ChainContext,
  baseSymbol: string,
  baseMint: string,
): Promise<PvpRisk> {
  const symbol = normalizeSymbol(baseSymbol);
  if (!symbol || !baseMint) return { risk: "none", symbol: baseSymbol, rival: null };

  let assets;
  try {
    assets = await getTokenInfo(ctx, baseSymbol);
  } catch {
    return { risk: "none", symbol: baseSymbol, rival: null };
  }

  const rival = assets
    .filter(
      (a) =>
        normalizeSymbol(a.symbol) === symbol &&
        a.mint &&
        a.mint !== baseMint &&
        (a.holders ?? 0) >= PVP_MIN_RIVAL_HOLDERS,
    )
    .sort((a, b) => (b.liquidity ?? 0) - (a.liquidity ?? 0))[0];

  if (!rival) return { risk: "none", symbol: baseSymbol, rival: null };

  return {
    risk: "high",
    symbol: baseSymbol,
    rival: {
      mint: rival.mint,
      name: rival.name,
      liquidity: rival.liquidity ?? 0,
      holders: rival.holders ?? 0,
      mcap: rival.mcap,
    },
  };
}

/**
 * Enrich the top-K pools (by score) with PVP flags. Returns a Map keyed by
 * poolAddress — only checked pools appear; absent means "not checked (low
 * priority)". Pools sharing a symbol reuse one cached search.
 */
export async function enrichPvpRisk(
  ctx: ChainContext,
  pools: Array<{ poolAddress: string; baseSymbol: string; baseMint: string; score: number }>,
  topK = PVP_TOP_POOLS,
): Promise<Map<string, PvpRisk>> {
  const out = new Map<string, PvpRisk>();
  const top = [...pools].sort((a, b) => b.score - a.score).slice(0, topK);
  if (top.length === 0) return out;

  // Cache Jupiter searches by symbol — multiple pools can share a symbol, and
  // storing the in-flight promise dedupes concurrent Promise.all callers too.
  const searchCache = new Map<string, Promise<TokenInfo[]> | null>();

  await Promise.all(
    top.map(async (p) => {
      const symbol = normalizeSymbol(p.baseSymbol);
      if (!symbol || !p.baseMint) return;

      let assets: TokenInfo[];
      const cached = searchCache.get(symbol);
      if (cached === null) return; // prior search failed
      if (cached) {
        assets = await cached;
      } else {
        // Start the fetch and cache the promise so concurrent callers reuse it.
        const inflight = getTokenInfo(ctx, p.baseSymbol).catch((e) => {
          searchCache.set(symbol, null);
          throw e;
        });
        searchCache.set(symbol, inflight);
        try {
          assets = await inflight;
        } catch {
          return;
        }
      }

      const rival = assets
        .filter(
          (a) =>
            normalizeSymbol(a.symbol) === symbol &&
            a.mint &&
            a.mint !== p.baseMint &&
            (a.holders ?? 0) >= PVP_MIN_RIVAL_HOLDERS,
        )
        .sort((a, b) => (b.liquidity ?? 0) - (a.liquidity ?? 0))[0];

      if (rival) {
        out.set(p.poolAddress, {
          risk: "high",
          symbol: p.baseSymbol,
          rival: {
            mint: rival.mint,
            name: rival.name,
            liquidity: rival.liquidity ?? 0,
            holders: rival.holders ?? 0,
            mcap: rival.mcap,
          },
        });
      }
    }),
  );

  return out;
}
