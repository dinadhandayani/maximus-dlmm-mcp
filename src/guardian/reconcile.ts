import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { PublicKey } from "../chain/context.js";
import { listOpenPositions, closePosition as dbClosePosition } from "../db/repos/positions.js";
import { appendDecision } from "../db/repos/decisions.js";
import { PAPER_PREFIX } from "./paper.js";

export interface ReconcileDeps {
  /** Resolve a position account; returns null when the account does not exist. */
  getAccountInfo?: (ctx: ChainContext, id: string) => Promise<unknown | null>;
}

const defaultGetAccountInfo = (ctx: ChainContext, id: string): Promise<unknown | null> =>
  ctx.connection.getAccountInfo(new PublicKey(id));

/**
 * Boot-time reconciliation. A daemon restart during `executeDecision` can leave a
 * position closed on-chain but still `open` in the DB — the on-chain close tx
 * landed, the DB write (close + decision) didn't. Such an orphan is then skipped
 * forever by the guardian (no matching on-chain position) and shows as a phantom
 * open position. On startup, mark any DB-open position whose on-chain account no
 * longer exists as closed.
 *
 * Fail-safe: acts ONLY on a definitive null account (genuinely closed). A
 * getAccountInfo error → skip that position (never false-close on a transient RPC
 * failure). Paper positions (synthetic ids) and dry-run/paper modes are skipped —
 * there is no real on-chain account to reconcile against.
 */
export async function reconcileOrphanedPositions(
  ctx: ChainContext,
  db: Database,
  now: number,
  deps: ReconcileDeps = {},
): Promise<{ checked: number; closed: string[] }> {
  if (ctx.dryRun || ctx.paper) return { checked: 0, closed: [] };
  const getAccountInfo = deps.getAccountInfo ?? defaultGetAccountInfo;
  const open = listOpenPositions(db).filter((p) => !p.id.startsWith(PAPER_PREFIX));
  const closed: string[] = [];
  for (const pos of open) {
    let info: unknown | null;
    try {
      info = await getAccountInfo(ctx, pos.id);
    } catch {
      continue; // RPC error → do NOT reconcile (fail-safe)
    }
    if (info === null) {
      dbClosePosition(db, pos.id, now);
      appendDecision(db, {
        ts: now,
        actor: "guardian",
        action: "RECONCILE_CLOSE",
        pool: pos.pool,
        position_id: pos.id,
        summary: "orphaned position closed on-chain",
        reason:
          "DB-open but on-chain account missing (likely a restart-interrupted close) — reconciled to closed at boot.",
        metrics: { reconciled: true },
      });
      closed.push(pos.id);
    }
  }
  return { checked: open.length, closed };
}
