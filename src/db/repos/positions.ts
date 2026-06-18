import type { Database } from "better-sqlite3";
import type { PositionRow } from "../types.js";

export interface InsertPositionInput {
  id: string;
  pool: string;
  base_mint: string;
  quote_mint: string;
  strategy: string;
  bin_lower: number;
  bin_upper: number;
  deploy_amount_sol: number;
  deploy_params: unknown;
  deployed_at: number;
}

export function insertPosition(db: Database, p: InsertPositionInput): void {
  db.prepare(
    `INSERT INTO positions
      (id, pool, base_mint, quote_mint, status, strategy, bin_lower, bin_upper,
       deploy_amount_sol, deploy_params, peak_pnl_pct, deployed_at, closed_at)
     VALUES
      (@id, @pool, @base_mint, @quote_mint, 'open', @strategy, @bin_lower, @bin_upper,
       @deploy_amount_sol, @deploy_params, 0, @deployed_at, NULL)`,
  ).run({ ...p, deploy_params: JSON.stringify(p.deploy_params ?? {}) });
}

export function getPosition(db: Database, id: string): PositionRow | undefined {
  return db.prepare("SELECT * FROM positions WHERE id = ?").get(id) as
    | PositionRow
    | undefined;
}

export function listOpenPositions(db: Database): PositionRow[] {
  return db
    .prepare("SELECT * FROM positions WHERE status = 'open' ORDER BY deployed_at")
    .all() as PositionRow[];
}

export function updatePeakPnl(db: Database, id: string, pnlPct: number): void {
  db.prepare(
    "UPDATE positions SET peak_pnl_pct = MAX(peak_pnl_pct, ?) WHERE id = ?",
  ).run(pnlPct, id);
}

export function incrementClaimedFees(db: Database, id: string, sol: number): void {
  db.prepare(
    "UPDATE positions SET claimed_fees_sol = claimed_fees_sol + ? WHERE id = ?",
  ).run(sol, id);
}

export function closePosition(db: Database, id: string, closedAt: number): void {
  db.prepare(
    "UPDATE positions SET status = 'closed', closed_at = ? WHERE id = ?",
  ).run(closedAt, id);
}
