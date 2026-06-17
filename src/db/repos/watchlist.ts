import type { Database } from "better-sqlite3";
import type { WatchlistRow } from "../types.js";

/**
 * Candidate pools that passed token-safety but failed entry timing (see
 * `watchTrigger.ts`). Distinct from `pool_memory` (post-trade scorecard) and
 * `cooldowns` (post-action throttle): the watchlist holds PRE-entry candidates
 * the harness wants to re-poll on a tight cadence without re-running discovery.
 */

export interface WatchInput {
  pool: string;
  token?: string;
  baseMint?: string;
  reason?: string;
  triggerVol24hUsd?: number;
  note?: string;
}

/** Upsert. On conflict the original `added_at` is preserved (not in UPDATE set). */
export function watchAdd(db: Database, item: WatchInput, ts: number): void {
  db.prepare(
    `INSERT INTO watchlist (pool, token, base_mint, reason, trigger_vol24h_usd, note, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(pool) DO UPDATE SET
       token = excluded.token,
       base_mint = excluded.base_mint,
       reason = excluded.reason,
       trigger_vol24h_usd = excluded.trigger_vol24h_usd,
       note = excluded.note`,
  ).run(
    item.pool,
    item.token ?? "",
    item.baseMint ?? "",
    item.reason ?? "",
    item.triggerVol24hUsd ?? 0,
    item.note ?? "",
    ts,
  );
}

export function watchRemove(db: Database, pool: string): void {
  db.prepare("DELETE FROM watchlist WHERE pool = ?").run(pool);
}

export function getWatch(db: Database, pool: string): WatchlistRow | undefined {
  return db.prepare("SELECT * FROM watchlist WHERE pool = ?").get(pool) as WatchlistRow | undefined;
}

export function listWatch(db: Database): WatchlistRow[] {
  return db.prepare("SELECT * FROM watchlist ORDER BY added_at ASC").all() as WatchlistRow[];
}

/** Stamp last_checked_at — metadata only, no chain effect. */
export function touchWatch(db: Database, pool: string, ts: number): void {
  db.prepare("UPDATE watchlist SET last_checked_at = ? WHERE pool = ?").run(ts, pool);
}
