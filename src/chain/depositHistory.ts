import type { ChainContext } from "./context.js";
import type { MeteoraPnlEntry } from "./types.js";

const METEORA_PNL_BASE = "https://dlmm.datapi.meteora.ag/positions";

function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Fetch per-position all-time deposit/withdraw/claimed-fee history (SOL) from the
 * Meteora /pnl API. Anti-corruption boundary: any non-OK response or throw yields
 * {} so callers fall back to the self-recorded model. Meteora's own precomputed
 * pnl pct is intentionally ignored (stale → would falsely suppress exits).
 */
export async function fetchDlmmPnlForPool(
  ctx: ChainContext,
  pool: string,
  wallet: string,
): Promise<Record<string, MeteoraPnlEntry>> {
  const url = `${METEORA_PNL_BASE}/${pool}/pnl?user=${wallet}&status=open&pageSize=100&page=1`;
  try {
    const res = await ctx.fetchImpl(url);
    if (!res.ok) return {};
    const data = (await res.json()) as { positions?: unknown[]; data?: unknown[] };
    const positions = data.positions ?? data.data ?? [];
    const out: Record<string, MeteoraPnlEntry> = {};
    for (const raw of positions as Record<string, any>[]) {
      const addr = (raw.positionAddress ?? raw.address ?? raw.position) as string | undefined;
      if (!addr) continue;
      out[addr] = {
        depositsSol: num(raw.allTimeDeposits?.total?.sol),
        withdrawalsSol: num(raw.allTimeWithdrawals?.total?.sol),
        claimedFeesSol: num(raw.allTimeFees?.total?.sol),
      };
    }
    return out;
  } catch {
    return {};
  }
}
