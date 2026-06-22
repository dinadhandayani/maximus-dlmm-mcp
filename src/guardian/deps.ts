import { getOnChainPositions } from "../chain/positions.js";
import { getActiveBin } from "../chain/activeBin.js";
import { closePosition } from "../chain/close.js";
import { getPoolFeePerTvl24h, poolMetricsLogFragment } from "../screening/feeMetrics.js";
import { getWalletBalances } from "../chain/balances.js";
import type { ChainContext } from "../chain/context.js";
import { PublicKey } from "../chain/context.js";
import type { MeteoraPnlEntry } from "../chain/types.js";
import { fetchDlmmPnlForPool } from "../chain/depositHistory.js";

/**
 * The chain/screening operations the guardian needs, injected so the runtime is
 * unit-testable with fakes. Production wiring uses realGuardianDeps().
 * `getActiveBin` is the price source for valuing the base side of a position
 * (without it, base holdings value at 0 -> a healthy in-range position reads a
 * large false loss).
 *
 * The guardian is exit-only: it has `closePosition` but NO `deployPosition`. The
 * harness re-enters via the deploy_position MCP tool after an OOR close.
 */
export interface DepositHistoryArgs {
  pool: string;
  positionAddrs: string[];
  wallet: string;
  ttlMs: number;
  now: number;
}

export interface GuardianDeps {
  getOnChainPositions: typeof getOnChainPositions;
  getActiveBin: typeof getActiveBin;
  getPoolFeePerTvl24h: typeof getPoolFeePerTvl24h;
  closePosition: typeof closePosition;
  getWalletBalances: typeof getWalletBalances;
  getDepositHistory?: (
    ctx: ChainContext,
    args: DepositHistoryArgs,
  ) => Promise<Record<string, MeteoraPnlEntry | null>>;
  // Best-effort pool snapshot (TVL / 24h vol / fee-TVL / volatility) folded into
  // guardian close decision metrics. Optional: never gates an action.
  getPoolMetrics?: (ctx: ChainContext, pool: string) => Promise<Record<string, number>>;
}

export function realGuardianDeps(): GuardianDeps {
  const cache = new Map<
    string,
    { at: number; byPosition: Record<string, MeteoraPnlEntry>; sigByPosition: Record<string, string | null> }
  >();

  const getDepositHistory = async (
    ctx: ChainContext,
    { pool, positionAddrs, wallet, ttlMs, now }: DepositHistoryArgs,
  ): Promise<Record<string, MeteoraPnlEntry | null>> => {
    const sigByPosition: Record<string, string | null> = {};
    await Promise.all(
      positionAddrs.map(async (addr) => {
        try {
          const sigs = await ctx.connection.getSignaturesForAddress(new PublicKey(addr), { limit: 1 });
          sigByPosition[addr] = sigs?.[0]?.signature ?? null;
        } catch {
          sigByPosition[addr] = null;
        }
      }),
    );

    const cached = cache.get(pool);
    const ageOk = cached !== undefined && now - cached.at < ttlMs;
    const sigsMatch = cached !== undefined && positionAddrs.every((a) => cached.sigByPosition[a] === sigByPosition[a]);

    let byPosition: Record<string, MeteoraPnlEntry>;
    if (ageOk && sigsMatch && cached) {
      byPosition = cached.byPosition;
    } else {
      byPosition = await fetchDlmmPnlForPool(ctx, pool, wallet);
      cache.set(pool, { at: now, byPosition, sigByPosition });
    }

    const out: Record<string, MeteoraPnlEntry | null> = {};
    for (const addr of positionAddrs) out[addr] = byPosition[addr] ?? null;
    return out;
  };

  return {
    getOnChainPositions, getActiveBin, getPoolFeePerTvl24h, closePosition, getWalletBalances,
    getDepositHistory,
    getPoolMetrics: poolMetricsLogFragment,
  };
}
