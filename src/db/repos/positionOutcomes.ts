import type { Database } from "better-sqlite3";

export interface PositionOutcomeRow {
  position_id: string;
  pool: string;
  symbol: string | null;
  category: string | null;
  strategy: string | null;
  deploy_sol: number | null;
  bins_lower: number | null;
  bins_upper: number | null;
  deploy_tvl_usd: number | null;
  deploy_vol24h: number | null;
  deploy_yield_pct: number | null;
  deploy_mcap: number | null;
  deploy_holders: number | null;
  deploy_organic: number | null;
  exit_reason: string | null;
  final_pnl_pct: number | null;
  peak_pnl_pct: number | null;
  duration_hours: number | null;
  claimed_fees_sol: number | null;
  close_vol24h: number | null;
  close_tvl_usd: number | null;
  lessons: string | null;
  grade: string | null;
  created_at: number;
}

export interface InsertOutcomeInput {
  position_id: string;
  pool: string;
  symbol?: string;
  category?: string;
  strategy?: string;
  deploy_sol?: number;
  bins_lower?: number;
  bins_upper?: number;
  deploy_tvl_usd?: number;
  deploy_vol24h?: number;
  deploy_yield_pct?: number;
  deploy_mcap?: number;
  deploy_holders?: number;
  deploy_organic?: number;
  exit_reason?: string;
  final_pnl_pct?: number;
  peak_pnl_pct?: number;
  duration_hours?: number;
  claimed_fees_sol?: number;
  close_vol24h?: number;
  close_tvl_usd?: number;
  lessons?: string;
  grade?: string;
}

export function insertOutcome(db: Database, o: InsertOutcomeInput): void {
  const now = Date.now();
  const cols = [
    "position_id", "pool", "symbol", "category", "strategy",
    "deploy_sol", "bins_lower", "bins_upper",
    "deploy_tvl_usd", "deploy_vol24h", "deploy_yield_pct",
    "deploy_mcap", "deploy_holders", "deploy_organic",
    "exit_reason", "final_pnl_pct", "peak_pnl_pct",
    "duration_hours", "claimed_fees_sol",
    "close_vol24h", "close_tvl_usd",
    "lessons", "grade", "created_at",
  ];
  const placeholders = cols.map(() => "?").join(", ");
  const vals = cols.map(c => {
    if (c === "created_at") return now;
    return (o as unknown as Record<string, unknown>)[c] ?? null;
  });
  db.prepare(
    `INSERT OR REPLACE INTO position_outcomes (${cols.join(", ")}) VALUES (${placeholders})`
  ).run(...vals);
}
