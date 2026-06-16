import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import type { Mutex } from "./mutex.js";
import type { GuardianDeps } from "./deps.js";
import { getConfig } from "../db/repos/config.js";
import { listOpenPositions, updatePeakPnl } from "../db/repos/positions.js";
import { insertSnapshot, recentSnapshots } from "../db/repos/snapshots.js";
import { evaluateRules } from "./rules.js";
import { derivePositionState } from "./state.js";
import { executeDecision } from "./executor.js";
import { runFlipPosition } from "./flip.js";

const SNAPSHOT_LOOKBACK = 240;

/**
 * One guardian management pass: for each open position with on-chain data, record
 * a snapshot, derive its state, evaluate the deterministic rules, and execute any
 * non-STAY decision. Read failures and missing data fail safe (skip, never crash).
 */
export async function runGuardianCycle(
  ctx: ChainContext,
  db: Database,
  mutex: Mutex,
  deps: GuardianDeps,
  now: number,
): Promise<void> {
  const cfg = getConfig(db);
  const open = listOpenPositions(db);
  if (open.length === 0) return;

  const priceCache = new Map<string, number>();
  const unresolvedPools = new Set<string>();
  const priceResolver = async (pool: string): Promise<number> => {
    if (priceCache.has(pool)) return priceCache.get(pool) as number;
    let price = 0;
    try {
      const bin = await deps.getActiveBin(ctx, pool);
      price = bin.price > 0 ? bin.price : 0;
    } catch {
      price = 0;
    }
    if (price <= 0) unresolvedPools.add(pool);
    priceCache.set(pool, price);
    return price;
  };

  let onChain;
  try {
    onChain = await deps.getOnChainPositions(ctx, { priceResolver });
  } catch {
    return;
  }
  const byId = new Map(onChain.map((p) => [p.position, p]));

  for (const position of open) {
    const oc = byId.get(position.id);
    if (!oc) continue;

    // Price unresolved → base side cannot be valued → skip rather than act on a
    // fabricated loss (a transient getActiveBin failure must never trip stop-loss).
    if (oc.baseAmount > 0 && unresolvedPools.has(position.pool)) continue;

    let feePerTvl24h: number;
    try {
      feePerTvl24h = (await deps.getPoolFeePerTvl24h(ctx, position.pool)) ?? cfg.lowYieldThreshold;
    } catch {
      feePerTvl24h = cfg.lowYieldThreshold;
    }

    const snaps = recentSnapshots(db, position.id, SNAPSHOT_LOOKBACK);
    const state = derivePositionState(position, oc, feePerTvl24h, snaps, now);

    insertSnapshot(db, {
      position_id: position.id, ts: now, pnl_pct: state.pnlPct, active_bin: oc.activeBin,
      in_range: oc.inRange, fees_sol: oc.unclaimedFeeQuote,
    });
    updatePeakPnl(db, position.id, state.pnlPct);

    let managed = false;
    try {
      managed = (JSON.parse(position.deploy_params || "{}") as { managed?: string }).managed === "bid_ask_flip";
    } catch {
      managed = false;
    }
    if (managed) {
      await runFlipPosition(ctx, db, mutex, deps, position, oc, state, cfg, now);
      continue;
    }

    const decision = evaluateRules(state, cfg);
    if (decision.metrics.invalid === true) {
      continue;
    }
    await executeDecision(ctx, db, mutex, deps, position, decision, state.pnlPct, now);
  }
}
