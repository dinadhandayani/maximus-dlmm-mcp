import type { Database } from "better-sqlite3";
import type { PoolMemoryRow } from "../types.js";

export function recordDeploy(db: Database, pool: string, ts: number): void {
  db.prepare(
    `INSERT INTO pool_memory (pool, deploys, last_deploy_at) VALUES (?, 1, ?)
     ON CONFLICT(pool) DO UPDATE SET deploys = deploys + 1, last_deploy_at = excluded.last_deploy_at`,
  ).run(pool, ts);
}

export function recordClose(db: Database, pool: string, pnlPct: number): void {
  const win = pnlPct >= 0 ? 1 : 0;
  const loss = pnlPct < 0 ? 1 : 0;
  db.prepare(
    `INSERT INTO pool_memory (pool, deploys, wins, losses, sum_pnl_pct) VALUES (?, 0, ?, ?, ?)
     ON CONFLICT(pool) DO UPDATE SET
       wins = wins + ?, losses = losses + ?, sum_pnl_pct = sum_pnl_pct + ?`,
  ).run(pool, win, loss, pnlPct, win, loss, pnlPct);
}

export function getPoolMemory(db: Database, pool: string): PoolMemoryRow | undefined {
  return db.prepare("SELECT * FROM pool_memory WHERE pool = ?").get(pool) as
    | PoolMemoryRow
    | undefined;
}
