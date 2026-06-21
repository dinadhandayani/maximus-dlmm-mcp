export type PositionStatus = "open" | "closed";
export type DecisionActor = "guardian" | "harness" | "agent";

export interface PositionRow {
  id: string;
  pool: string;
  base_mint: string;
  quote_mint: string;
  status: PositionStatus;
  strategy: string;
  bin_lower: number;
  bin_upper: number;
  deploy_amount_sol: number;
  deploy_params: string; // JSON
  peak_pnl_pct: number;
  claimed_fees_sol: number;
  deployed_at: number;
  closed_at: number | null;
}

export interface SnapshotRow {
  id: number;
  position_id: string;
  ts: number;
  pnl_pct: number;
  active_bin: number;
  in_range: number; // 0|1
  fees_sol: number;
}

export interface DecisionRow {
  id: number;
  ts: number;
  actor: DecisionActor;
  action: string;
  pool: string | null;
  position_id: string | null;
  summary: string;
  reason: string;
  metrics: string; // JSON
}

export interface PoolMemoryRow {
  pool: string;
  deploys: number;
  wins: number;
  losses: number;
  sum_pnl_pct: number;
  last_deploy_at: number | null;
}

export interface CooldownRow {
  pool: string;
  expires_at: number;
  reason: string;
}

export interface WatchlistRow {
  pool: string;
  token: string;
  base_mint: string;
  reason: string;
  trigger_vol_usd: number;
  note: string;
  added_at: number;
  last_checked_at: number | null;
}

export interface JournalRow {
  id: number;
  date: string;
  wins: string;
  losses: string;
  patterns: string;
  lessons: string;
  market_ctx: string;
  created_at: number;
}
