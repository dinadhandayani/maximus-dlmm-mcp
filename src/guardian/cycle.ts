import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import type { Mutex } from "./mutex.js";
import type { GuardianDeps } from "./deps.js";
import { getConfig } from "../db/repos/config.js";
import { listOpenPositions, updatePeakPnl } from "../db/repos/positions.js";
import { insertSnapshot, recentSnapshots } from "../db/repos/snapshots.js";
import { pruneStaleWatch } from "../db/repos/watchlist.js";
import { appendDecision } from "../db/repos/decisions.js";
import { evaluateRules } from "./rules.js";
import { derivePositionState } from "./state.js";
import { executeDecision } from "./executor.js";
import { PAPER_PREFIX } from "./paper.js";
import type { MeteoraPnlEntry } from "../chain/types.js";

// Keep enough snapshots to calculate OOR streak for the longest wait time.
// OOR_ALL_BASE waits 180min, at 10s interval = 1080 snapshots. Add margin for safety.
const SNAPSHOT_LOOKBACK = 1500;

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

  // Watchlist maintenance: auto-remove parked candidates that never deployed
  // within the TTL. Runs BEFORE the no-position early-return — the watchlist can
  // hold entries while zero positions are open. Pure DB cleanup, no signing.
  if (cfg.watchlistTtlHours > 0) {
    const pruned = pruneStaleWatch(db, now - cfg.watchlistTtlHours * 3_600_000);
    for (const pool of pruned) {
      appendDecision(db, {
        ts: now, actor: "guardian", action: "WATCH_PRUNE", pool, position_id: null,
        summary: "watchlist auto-removed", reason: `no deploy within ${cfg.watchlistTtlHours}h TTL`,
        metrics: { ttlHours: cfg.watchlistTtlHours },
      });
    }
  }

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

  // Batch-fetch Meteora deposit/withdraw/claimed-fee history per pool for REAL
  // positions only (paper-* have no on-chain history). Failure → null → each
  // position falls back to its self-recorded cost basis (fail-safe).
  const realizedById = new Map<string, MeteoraPnlEntry | null>();
  if (deps.getDepositHistory) {
    const ttlMs = (cfg.depositCacheTtlSec ?? 300) * 1000;
    const realByPool = new Map<string, string[]>();
    for (const position of open) {
      if (position.id.startsWith(PAPER_PREFIX)) continue;
      const list = realByPool.get(position.pool) ?? [];
      list.push(position.id);
      realByPool.set(position.pool, list);
    }
    await Promise.all(
      [...realByPool.entries()].map(async ([pool, addrs]) => {
        try {
          const data = await deps.getDepositHistory!(ctx, {
            pool, positionAddrs: addrs, wallet: ctx.walletAddress, ttlMs, now,
          });
          for (const addr of addrs) realizedById.set(addr, data[addr] ?? null);
        } catch {
          for (const addr of addrs) realizedById.set(addr, null);
        }
      }),
    );
  }

  for (const position of open) {
    const oc = byId.get(position.id);
    if (!oc) continue;

    // Price unresolved → base side cannot be valued → skip rather than act on a
    // fabricated loss (a transient getActiveBin failure must never trip stop-loss).
    if (oc.baseAmount > 0 && unresolvedPools.has(position.pool)) continue;

    // Freshly deployed position whose on-chain value has not settled yet reads
    // currentValueSol≈0 → a fabricated ~-100% pnl that would instantly trip
    // STOP_LOSS the moment after deploy. Skip until the value settles or the
    // grace window passes (mirrors the unresolved-price skip above). A genuine
    // total loss is still caught once minutesOpen exceeds the grace window.
    const minutesOpen = (now - position.deployed_at) / 60_000;
    if (
      minutesOpen < cfg.settleGraceMinutes &&
      oc.currentValueSol <= position.deploy_amount_sol * 0.1
    ) {
      continue;
    }

    let feePerTvl24h: number;
    try {
      feePerTvl24h = (await deps.getPoolFeePerTvl24h(ctx, position.pool)) ?? cfg.lowYieldThreshold;
    } catch {
      feePerTvl24h = cfg.lowYieldThreshold;
    }

    const snaps = recentSnapshots(db, position.id, SNAPSHOT_LOOKBACK);
    const state = derivePositionState(position, oc, feePerTvl24h, snaps, now, realizedById.get(position.id) ?? null);

    insertSnapshot(db, {
      position_id: position.id, ts: now, pnl_pct: state.pnlPct, active_bin: oc.activeBin,
      in_range: oc.inRange, fees_sol: oc.unclaimedFeeQuote,
    });
    updatePeakPnl(db, position.id, state.pnlPct);

    const decision = evaluateRules(state, cfg);
    if (decision.metrics.invalid === true) {
      continue;
    }

    // OOR-while-STAY diagnostic: log ONLY on the in-range → out-of-range
    // transition (detected via the prior snapshot), never per tick. Previously
    // this wrote a `DIAGNOSTIC` row every guardian tick (~90s), spamming the
    // audit/decision log — one OOR-below position waiting oorAllBaseWaitMinutes
    // (180min) produced ~120 rows of identical "OOR but STAY" noise that buried
    // real decisions in get_recent_decisions. The OOR streak itself is already
    // captured in the snapshots table (in_range per tick), so the decision table
    // gains nothing from repeating it. `console.debug` surfaces it only when
    // LOG_LEVEL=debug, and only once per transition.
    if (!state.inRange && decision.action === "STAY" && snaps.length > 0 && snaps[0].in_range === 1) {
      const wait =
        state.oorDirection === "above" ? cfg.oorAllQuoteWaitMinutes
        : state.oorDirection === "below" ? cfg.oorAllBaseWaitMinutes
        : cfg.oorWaitMinutes;
      console.debug(
        `[guardian] ${position.id} went OOR (${state.oorDirection}) — STAY, waiting ${wait}min threshold (${state.minutesOutOfRange.toFixed(0)}m so far)`,
      );
    }

    // CRITICAL: wrap executeDecision in try-catch so one failing position doesn't
    // crash the entire cycle. Log the error and continue with remaining positions.
    try {
      await executeDecision(ctx, db, mutex, deps, position, decision, state.pnlPct, now);
    } catch (error) {
      // Record the failure but don't crash the cycle
      appendDecision(db, {
        ts: now,
        actor: "guardian",
        action: "ERROR",
        pool: position.pool,
        position_id: position.id,
        summary: "executeDecision failed",
        reason: error instanceof Error ? error.message : String(error),
        metrics: { error: true },
      });
    }
  }
}
