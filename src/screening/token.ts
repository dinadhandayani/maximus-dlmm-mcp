import type { ChainContext } from "../chain/context.js";

export const JUP_DATAPI = "https://datapi.jup.ag/v1";

export interface TokenAudit {
  mint_disabled: boolean | undefined;
  freeze_disabled: boolean | undefined;
  top_holders_pct: number | null;
  bot_holders_pct: number | null;
}

export interface TokenInfo {
  mint: string;
  name: string;
  symbol: string;
  mcap: number | null;
  price: number | null;
  liquidity: number | null;
  holders: number | null;
  organic_score: number | null;
  organic_label: string | null;
  launchpad: string | null;
  audit: TokenAudit | null;
}

interface RawAsset {
  id?: string;
  name?: string;
  symbol?: string;
  mcap?: number;
  usdPrice?: number;
  liquidity?: number;
  holderCount?: number;
  organicScore?: number;
  organicScoreLabel?: string;
  launchpad?: string;
  audit?: {
    mintAuthorityDisabled?: boolean;
    freezeAuthorityDisabled?: boolean;
    topHoldersPercentage?: number;
    botHoldersPercentage?: number;
  };
}

function mapAsset(t: RawAsset): TokenInfo {
  return {
    mint: t.id ?? "",
    name: t.name ?? "",
    symbol: t.symbol ?? "",
    mcap: t.mcap ?? null,
    price: t.usdPrice ?? null,
    liquidity: t.liquidity ?? null,
    holders: t.holderCount ?? null,
    organic_score: t.organicScore ?? null,
    organic_label: t.organicScoreLabel ?? null,
    launchpad: t.launchpad ?? null,
    audit: t.audit
      ? {
          mint_disabled: t.audit.mintAuthorityDisabled,
          freeze_disabled: t.audit.freezeAuthorityDisabled,
          top_holders_pct: t.audit.topHoldersPercentage ?? null,
          bot_holders_pct: t.audit.botHoldersPercentage ?? null,
        }
      : null,
  };
}

/** Search Jupiter for token assets by mint/symbol/name. Returns [] on failure. */
export async function getTokenInfo(ctx: ChainContext, query: string): Promise<TokenInfo[]> {
  try {
    const res = await ctx.fetchImpl(`${JUP_DATAPI}/assets/search?query=${encodeURIComponent(query)}`);
    if (!res.ok) return [];
    const body = (await res.json()) as RawAsset[];
    return (Array.isArray(body) ? body : []).map(mapAsset);
  } catch {
    return [];
  }
}

export interface TokenNarrative {
  mint: string;
  narrative: string | null;
  status: string | null;
}

/** Fetch the ChainInsight narrative for a mint. Returns nulls on failure. */
export async function getTokenNarrative(ctx: ChainContext, mint: string): Promise<TokenNarrative> {
  try {
    const res = await ctx.fetchImpl(`${JUP_DATAPI}/chaininsight/narrative/${encodeURIComponent(mint)}`);
    if (!res.ok) return { mint, narrative: null, status: null };
    const body = (await res.json()) as { narrative?: string; status?: string };
    return { mint, narrative: body.narrative ?? null, status: body.status ?? null };
  } catch {
    return { mint, narrative: null, status: null };
  }
}
