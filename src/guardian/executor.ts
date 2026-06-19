import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { persistsState } from "../chain/context.js";
import { paperId } from "./paper.js";
import type { Mutex } from "./mutex.js";
import type { GuardianDeps } from "./deps.js";
import type { RuleDecision } from "./types.js";
import type { PositionRow } from "../db/types.js";
import { getConfig } from "../db/repos/config.js";
import { closePosition as dbClosePosition, getPosition, insertPosition } from "../db/repos/positions.js";
import { recordClose, recordDeploy } from "../db/repos/poolMemory.js";
import { setCooldown } from "../db/repos/cooldowns.js";
import { appendDecision } from "../db/repos/decisions.js";
import { deriveCooldown } from "./rules.js";

/** Count prior REBALANCE (out-of-range) decisions recorded for a pool. */
export function countPriorOorEvents(db: Database, pool: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM decisions WHERE pool = ? AND action = 'REBALANCE'")
    .get(pool) as { n: number };
  return row.n;
}

/**
 * Execute a guardian decision for one position under the shared mutex. CLOSE and
 * REBALANCE send transactions via the injected deps; STAY does nothing. In dry-run
 * the chain op simulates and the decision is logged, but DB position state is NOT
 * mutated. A re-check that the position is still open guards against double-acting.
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

    if (decision.action === "CLOSE") {
      const res = await deps.closePosition(ctx, {
        positionAddress: position.id,
        poolAddress: position.pool,
        baseMint: position.base_mint,
      });
      appendDecision(db, {
        ts: now, actor: "guardian", action: decision.rule ?? "CLOSE", pool: position.pool,
        position_id: position.id, summary: decision.action, reason: decision.reason,
        metrics: { ...metrics, dryRun: ctx.dryRun, success: res.success },
      });
      if (res.success && persistsState(ctx)) {
        dbClosePosition(db, position.id, now);
        recordClose(db, position.pool, pnlPct);
        if (decision.rule) {
          const cd = deriveCooldown(decision.rule, { priorOorEvents: countPriorOorEvents(db, position.pool) }, cfg);
          if (cd) setCooldown(db, position.pool, now + cd.ms, cd.reason);
        }
      }
      return;
    }

    if (decision.action === "REBALANCE") {
      const priorOor = countPriorOorEvents(db, position.pool);
      const closeRes = await deps.closePosition(ctx, {
        positionAddress: position.id, poolAddress: position.pool, baseMint: position.base_mint,
      });
      appendDecision(db, {
        ts: now, actor: "guardian", action: "REBALANCE", pool: position.pool, position_id: position.id,
        summary: "rebalance", reason: decision.reason,
        metrics: { ...metrics, dryRun: ctx.dryRun, closeSuccess: closeRes.success },
      });
      if (!closeRes.success || (ctx.dryRun && !ctx.paper)) return;

      dbClosePosition(db, position.id, now);
      recordClose(db, position.pool, pnlPct);

      const params = JSON.parse(position.deploy_params || "{}") as {
        strategy?: string; binsBelow?: number; binsAbove?: number; amountSol?: number; deployPriceSol?: number;
      };
      // Paper: re-center resets the entry price to the new active bin so the
      // simulator tracks PnL from the rebalanced position, not the old entry.
      if (ctx.paper) {
        try { params.deployPriceSol = (await deps.getActiveBin(ctx, position.pool)).price; } catch { /* keep prior */ }
      }
      const deployRes = await deps.deployPosition(ctx, {
        poolAddress: position.pool,
        strategy: (params.strategy as "spot" | "curve" | "bid_ask") ?? "spot",
        amountSol: params.amountSol ?? position.deploy_amount_sol,
        binsBelow: params.binsBelow ?? 10,
        binsAbove: params.binsAbove ?? 10,
      });
      const newId = deployRes.position ?? (ctx.paper ? paperId(position.pool, now) : undefined);
      if (deployRes.success && newId) {
        insertPosition(db, {
          id: newId, pool: position.pool, base_mint: position.base_mint,
          quote_mint: position.quote_mint, strategy: params.strategy ?? "spot",
          bin_lower: deployRes.lowerBinId ?? 0, bin_upper: deployRes.upperBinId ?? 0,
          deploy_amount_sol: params.amountSol ?? position.deploy_amount_sol,
          deploy_params: params, deployed_at: now,
        });
        recordDeploy(db, position.pool, now);
      }
      const cd = deriveCooldown("OUT_OF_RANGE", { priorOorEvents: priorOor }, cfg);
      if (cd) setCooldown(db, position.pool, now + cd.ms, cd.reason);
      return;
    }
  });
}
