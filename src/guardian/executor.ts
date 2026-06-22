import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { persistsState } from "../chain/context.js";
import type { Mutex } from "./mutex.js";
import type { GuardianDeps } from "./deps.js";
import type { RuleDecision } from "./types.js";
import type { PositionRow } from "../db/types.js";
import { getConfig } from "../db/repos/config.js";
import { closePosition as dbClosePosition, getPosition } from "../db/repos/positions.js";
import { recordClose } from "../db/repos/poolMemory.js";
import { setCooldown } from "../db/repos/cooldowns.js";
import { appendDecision } from "../db/repos/decisions.js";
import { insertOutcome } from "../db/repos/positionOutcomes.js";
import { getTokenInfo } from "../screening/token.js";
import { deriveCooldown } from "./rules.js";

/** Best-effort token symbol lookup via Jupiter. Returns undefined on failure. */
async function resolveSymbol(ctx: ChainContext, baseMint: string): Promise<string | undefined> {
  try {
    const info = await getTokenInfo(ctx, baseMint);
    return info?.[0]?.symbol;
  } catch { return undefined; }
}

/**
 * Execute a guardian decision for one position under the shared mutex. CLOSE sends
 * a transaction via the injected deps; STAY does nothing. The guardian is exit-only
 * — it never deploys or re-centers (re-entry after an OOR close is the harness's
 * job via the deploy_position MCP tool). In dry-run the chain op simulates and the
 * decision is logged, but DB position state is NOT mutated. A re-check that the
 * position is still open guards against double-acting.
 */
export async function executeDecision(
  ctx: ChainContext,
  db: Database,
  mutex: Mutex,
  deps: GuardianDeps,
  position: PositionRow,
  decision: RuleDecision,
  pnlPct: number,
  now: number,
): Promise<void> {
  if (decision.action === "STAY") return;

  await mutex.runExclusive(async () => {
    const fresh = getPosition(db, position.id);
    if (!fresh || fresh.status !== "open") return;

    const cfg = getConfig(db);
    // Best-effort pool snapshot (TVL / 24h vol / fee-TVL / volatility) for the
    // decision log; never gates the action (failure → {}).
    const poolMx = deps.getPoolMetrics ? await deps.getPoolMetrics(ctx, position.pool) : {};
    const metrics = { ...decision.metrics, pnlPct, ...poolMx } as Record<string, number | boolean>;

    // CLOSE is the only non-STAY action (guardian is exit-only).
    const res = await deps.closePosition(ctx, {
      positionAddress: position.id,
      poolAddress: position.pool,
      baseMint: position.base_mint,
    });
    appendDecision(db, {
      ts: now, actor: "guardian", action: decision.rule ?? "CLOSE", pool: position.pool,
      position_id: position.id, summary: "CLOSE", reason: decision.reason,
      metrics: { ...metrics, dryRun: ctx.dryRun, success: res.success },
    });
    if (res.success && persistsState(ctx)) {
      dbClosePosition(db, position.id, now);
      recordClose(db, position.pool, pnlPct);
      // Record position outcome for learning
      const durH = position.deployed_at ? (now - position.deployed_at) / 3600000 : undefined;
      const pmx = poolMx as Record<string, number | undefined> | undefined;
      const symbol = await resolveSymbol(ctx, position.base_mint);
      insertOutcome(db, {
        position_id: position.id, pool: position.pool,
        symbol, strategy: position.strategy, deploy_sol: position.deploy_amount_sol,
        bins_lower: position.bin_lower, bins_upper: position.bin_upper,
        exit_reason: decision.rule ?? "CLOSE",
        final_pnl_pct: pnlPct, peak_pnl_pct: position.peak_pnl_pct,
        duration_hours: durH, claimed_fees_sol: position.claimed_fees_sol,
        deploy_tvl_usd: pmx?.tvlUsd,
        deploy_vol24h: pmx?.vol24hUsd,
        deploy_yield_pct: pmx?.feePerTvl,
      });
      if (decision.rule) {
        const cd = deriveCooldown(decision.rule, cfg);
        if (cd) setCooldown(db, position.base_mint, now + cd.ms, cd.reason);
      }
    }
  });
}
