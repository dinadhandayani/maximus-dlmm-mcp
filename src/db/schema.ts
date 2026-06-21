import type { Database } from "better-sqlite3";

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS positions (
  id TEXT PRIMARY KEY,
  pool TEXT NOT NULL,
  base_mint TEXT NOT NULL,
  quote_mint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  strategy TEXT NOT NULL,
  bin_lower INTEGER NOT NULL,
  bin_upper INTEGER NOT NULL,
  deploy_amount_sol REAL NOT NULL,
  deploy_params TEXT NOT NULL DEFAULT '{}',
  peak_pnl_pct REAL NOT NULL DEFAULT 0,
  claimed_fees_sol REAL NOT NULL DEFAULT 0,
  deployed_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_positions_status ON positions(status);

CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  pnl_pct REAL NOT NULL,
  active_bin INTEGER NOT NULL,
  in_range INTEGER NOT NULL,
  fees_sol REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_snapshots_pos_ts ON snapshots(position_id, ts);

CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('guardian', 'harness', 'agent')),
  action TEXT NOT NULL,
  pool TEXT,
  position_id TEXT,
  summary TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  metrics TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_decisions_ts ON decisions(ts);

CREATE TABLE IF NOT EXISTS pool_memory (
  pool TEXT PRIMARY KEY,
  deploys INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  sum_pnl_pct REAL NOT NULL DEFAULT 0,
  last_deploy_at INTEGER
);

CREATE TABLE IF NOT EXISTS cooldowns (
  base_mint TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS token_blacklist (
  mint TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dev_blocklist (
  wallet TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS watchlist (
  pool TEXT PRIMARY KEY,
  token TEXT NOT NULL DEFAULT '',
  base_mint TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  trigger_vol_usd REAL NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  added_at INTEGER NOT NULL,
  last_checked_at INTEGER
);

CREATE TABLE IF NOT EXISTS journals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL UNIQUE,
  wins TEXT NOT NULL DEFAULT '',
  losses TEXT NOT NULL DEFAULT '',
  patterns TEXT NOT NULL DEFAULT '',
  lessons TEXT NOT NULL DEFAULT '',
  market_ctx TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_journals_date ON journals(date);

CREATE TABLE IF NOT EXISTS position_outcomes (
  position_id TEXT PRIMARY KEY,
  pool TEXT NOT NULL,
  symbol TEXT,
  category TEXT,
  strategy TEXT,
  deploy_sol REAL,
  bins_lower INTEGER,
  bins_upper INTEGER,
  deploy_tvl_usd REAL,
  deploy_vol24h REAL,
  deploy_yield_pct REAL,
  deploy_mcap REAL,
  deploy_holders INTEGER,
  deploy_organic REAL,
  exit_reason TEXT,
  final_pnl_pct REAL,
  peak_pnl_pct REAL,
  duration_hours REAL,
  claimed_fees_sol REAL,
  close_vol24h REAL,
  close_tvl_usd REAL,
  lessons TEXT,
  grade TEXT,
  created_at INTEGER NOT NULL
);
`;

export function applySchema(db: Database): void {
  db.exec(SCHEMA_SQL);
  migratePositionsClaimedFees(db);
  migrateWatchlistTriggerColumn(db);
  migrateCooldownsPoolToBaseMint(db);
}

/** Add claimed_fees_sol to positions tables created before this column existed.
 *  Idempotent: only ALTERs when the column is absent. */
function migratePositionsClaimedFees(db: Database): void {
  const cols = db.prepare("PRAGMA table_info(positions)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "claimed_fees_sol")) {
    db.exec("ALTER TABLE positions ADD COLUMN claimed_fees_sol REAL NOT NULL DEFAULT 0");
  }
}

/** Rename watchlist.trigger_vol24h_usd → trigger_vol_usd on DBs created before the
 *  window-agnostic name. Idempotent: only renames when the old column is present
 *  and the new one is absent. */
function migrateWatchlistTriggerColumn(db: Database): void {
  const cols = db.prepare("PRAGMA table_info(watchlist)").all() as { name: string }[];
  const names = cols.map((c) => c.name);
  if (names.includes("trigger_vol24h_usd") && !names.includes("trigger_vol_usd")) {
    db.exec("ALTER TABLE watchlist RENAME COLUMN trigger_vol24h_usd TO trigger_vol_usd");
  }
}

/** Rename cooldowns.pool → cooldowns.base_mint on DBs created before the schema
 *  was updated to use base_mint. Idempotent: only renames when the old column is
 *  present and the new one is absent. The code (activeCooldownMints) queries
 *  base_mint, so without this migration screening_context fails with
 *  "no such column: base_mint". */
function migrateCooldownsPoolToBaseMint(db: Database): void {
  const cols = db.prepare("PRAGMA table_info(cooldowns)").all() as { name: string }[];
  const names = cols.map((c) => c.name);
  if (names.includes("pool") && !names.includes("base_mint")) {
    db.exec("ALTER TABLE cooldowns RENAME COLUMN pool TO base_mint");
  }
}
