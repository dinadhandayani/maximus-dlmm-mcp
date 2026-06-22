import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { PublicKey } from "@solana/web3.js";
import { listOpenPositions, closePosition as dbClosePosition } from "../db/repos/positions.js";
import { appendDecision } from "../db/repos/decisions.js";
import { getConfig } from "../db/repos/config.js";
import { PAPER_PREFIX } from "./paper.js";

export interface ReconcileDeps {
  /** Resolve a position account; returns null when the account does not exist. */
  getAccountInfo?: (ctx: ChainContext, id: string) => Promise<unknown | null>;
  /** Injectable re-poll delay; defaults to a real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultGetAccountInfo = (ctx: ChainContext, id: string): Promise<unknown | null> =>
  ctx.connection.getAccountInfo(new PublicKey(id));

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Minimum position age (minutes) before reconcile will act on a null account.
 *  A freshly-deployed position is the most exposed to RPC indexer lag: the node
 *  may not have indexed the create tx yet and so reports null. The guardian's
 *  settleGraceMinutes covers exits; reconcile needs its own (acts once at boot,
 *  so one missed cycle = the position is gone from the DB forever). Falls back
 *  to the guardian's settleGraceMinutes when this is <= 0. */
const RECONCILE_GRACE_MINUTES_FALLBACK = 10;

/**
 * Boot-time reconciliation. A daemon restart during `executeDecision` can leave a
 * position closed on-chain but still `open` in the DB — the on-chain close tx
 * landed, the DB write (close + decision) didn't. Such an orphan is then skipped
 * forever by the guardian (no matching on-chain position) and shows as a phantom
 * open position. On startup, mark any DB-open position whose on-chain account no
 * longer exists as closed.
 *
 * Fail-safe on RPC lag: Solana `getAccountInfo` can return null when a node is
 * lagging (hasn't indexed recent blocks), NOT only when the account is gone. To
 * avoid false-closing a live position — which would orphan the SOL locked in it
 * with no guardian watching — we require:
 *   1. The position is older than the grace window (fresh deploys are most
 *      exposed to indexer lag).
 *   2. The null is CONSISTENT across a short re-poll (a lagging node often
 *      catches up within a second or two). A single transient null does not act.
 * RPC errors (throw) always skip that position (never false-close on a fault).
 *
 * Paper positions (synthetic ids) and dry-run/paper modes are skipped — there is
 * no real on-chain account to reconcile against.
 */
export async function reconcileOrphanedPositions(
  ctx: ChainContext,
  db: Database,
  now: number,
  deps: ReconcileDeps = {},
): Promise<{ checked: number; closed: string[]; skippedFresh: string[]; unconfirmed: string[] }> {
  if (ctx.dryRun || ctx.paper) return { checked: 0, closed: [], skippedFresh: [], unconfirmed: [] };
  const getAccountInfo = deps.getAccountInfo ?? defaultGetAccountInfo;
  const sleep = deps.sleep ?? realSleep;
  const cfg = getConfig(db);
  const graceMs = (cfg.reconcileGraceMinutes > 0 ? cfg.reconcileGraceMinutes : RECONCILE_GRACE_MINUTES_FALLBACK) * 60_000;
  const rePollDelayMs = cfg.reconcileRePollMs > 0 ? cfg.reconcileRePollMs : 2000;

  const open = listOpenPositions(db).filter((p) => !p.id.startsWith(PAPER_PREFIX));
  const closed: string[] = [];
  const skippedFresh: string[] = [];
  const unconfirmed: string[] = [];

  for (const pos of open) {
    // Grace window: a position younger than grace is too exposed to RPC indexer
    // lag to act on a null. Skip it this boot; next boot (or the guardian cycle)
    // will re-evaluate once it has aged.
    if (now - pos.deployed_at < graceMs) {
      skippedFresh.push(pos.id);
      continue;
    }

    let firstNull = false;
    try {
      const info = await getAccountInfo(ctx, pos.id);
      if (info !== null) continue; // account exists → not an orphan
      firstNull = true;
    } catch {
      continue; // RPC error → do NOT reconcile (fail-safe)
    }

    // First read was null. Re-confirm after a short delay: a lagging node often
    // catches up within a second or two. Only close if the null is consistent.
    await sleep(rePollDelayMs);
    try {
      const reInfo = await getAccountInfo(ctx, pos.id);
      if (reInfo !== null) {
        // Transient null — the account is actually there. Do NOT close.
        unconfirmed.push(pos.id);
        continue;
      }
    } catch {
      // Re-poll errored → we can't be sure. Fail-safe: do not close this boot.
      unconfirmed.push(pos.id);
      continue;
    }

    // Two consistent nulls on a position past the grace window → genuinely gone.
    dbClosePosition(db, pos.id, now);
    appendDecision(db, {
      ts: now,
      actor: "guardian",
      action: "RECONCILE_CLOSE",
      pool: pos.pool,
      position_id: pos.id,
      summary: "orphaned position closed on-chain",
      reason:
        "DB-open but on-chain account missing across two reads past the grace window (likely a restart-interrupted close) — reconciled to closed at boot.",
      metrics: { reconciled: true },
    });
    closed.push(pos.id);
  }
  return { checked: open.length, closed, skippedFresh, unconfirmed };
}
