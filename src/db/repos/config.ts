import type { Database } from "better-sqlite3";

export type SizingMode = "flat" | "compound";

export interface RuntimeConfig {
  slPct: number;            // stop-loss trigger (negative pct)
  takeProfitPct: number;    // hard take-profit: close when pnl >= this (<=0 disables)
  trailingDropPct: number;  // trailing TP drop from peak
  trailingActivationPct: number; // trailing arms only after peak >= this (0 = any positive peak)
  trailingMinExitPct: number; // trailing only closes while pnl >= this (0 = never realize a loss; negative = legacy pure drop)
  oorWaitMinutes: number;   // minutes out-of-range before rebalance
  oorAllQuoteWaitMinutes: number; // OOR_ALL_QUOTE close threshold (all-SOL, e.g. pumped past range)
  oorAllBaseWaitMinutes: number;  // OOR_ALL_BASE close threshold (all-token, e.g. dumped past range)
  settleGraceMinutes: number; // min position age before exits may fire (skip while a fresh deploy's on-chain value is unsettled → fabricated ~-100% pnl)
  lowYieldThreshold: number; // min fee/tvl 24h
  lowYieldGraceMinutes: number; // min position age before LOW_YIELD can fire
  rebalanceSlippageBps: number;
  lowYieldCooldownMs: number;
  repeatOorCooldownMs: number;
  stopLossCooldownMs: number;      // token-level cooldown after stop-loss
  takeProfitCooldownMs: number;    // token-level cooldown after take-profit
  defaultCloseCooldownMs: number;  // token-level cooldown for other closes (rebalance, thesis-break, etc.)
  guardianIntervalMs: number;
  minSwapSol: number;           // min SOL value of a claimed base fee before auto-swapping it (dust guard)
  swapSettleAttempts: number;   // max wallet-balance reads when waiting for freed base to settle post close/claim (indexer lag)
  swapSettleMs: number;         // delay between those reads, ms
  // ── sizing framework ──
  sizingMode: SizingMode;       // flat per-position size, or compound (grow with bankroll)
  baseSizeSol: number;          // flat per-position SOL
  compoundFraction: number;     // compound per-position = walletSol * this
  stage2MinSol: number;         // wallet >= this -> stage 2
  stage3MinSol: number;         // wallet >= this -> stage 3
  maxWalletFraction: number;    // hard cap: per-position <= walletSol * this
  lowMcapThreshold: number;     // mcap below this is "low"
  lowMcapMaxSol: number;        // hard cap for low-mcap positions
  maxPositionSol: number;       // global hard cap
  maxFlips: number;             // max times a position may be flipped
  // ── entry economics gate (advisory; see strategy/entry.ts + check_entry tool) ──
  minEntryVol24hUsd: number;    // pool 24h volume floor (dead-pool kill)
  minEntryDailyYieldPct: number; // size-diluted daily fee-yield hurdle
  minEntryVol1hUsd: number;     // watchlist trigger floor over the trigger window (default 5000)
  triggerTimeframe: string;     // Meteora timeframe for the watchlist volume trigger (default "1h")
  // ── Meteora /pnl deposit-history cache ──
  depositCacheTtlSec: number;   // Meteora /pnl deposit-history cache TTL (seconds)
  // ── watchlist maintenance ──
  watchlistTtlHours: number;    // auto-remove watchlist entries older than this that never deployed (<=0 disables)
}

export const DEFAULT_CONFIG: RuntimeConfig = {
  slPct: -20,
  takeProfitPct: 0, // disabled by default; harness opts in
  trailingDropPct: 7,
  trailingActivationPct: 0, // arm trailing at any positive peak (legacy behavior)
  trailingMinExitPct: 0, // never realize a loss via trailing
  oorWaitMinutes: 30,
  oorAllQuoteWaitMinutes: 30,
  oorAllBaseWaitMinutes: 180,
  settleGraceMinutes: 3,
  lowYieldThreshold: 0.005,
  lowYieldGraceMinutes: 60,
  rebalanceSlippageBps: 100,
  lowYieldCooldownMs: 4 * 60 * 60 * 1000,
  repeatOorCooldownMs: 12 * 60 * 60 * 1000,
  stopLossCooldownMs: 6 * 60 * 60 * 1000,      // 6 hours
  takeProfitCooldownMs: 3 * 60 * 60 * 1000,    // 3 hours
  defaultCloseCooldownMs: 3 * 60 * 60 * 1000,  // 3 hours
  guardianIntervalMs: 90 * 1000,
  minSwapSol: 0.01,
  swapSettleAttempts: 5,
  swapSettleMs: 1500,
  sizingMode: "flat",
  baseSizeSol: 1,
  compoundFraction: 0.1,
  stage2MinSol: 10,
  stage3MinSol: 100,
  maxWalletFraction: 0.5,
  lowMcapThreshold: 1_000_000,
  lowMcapMaxSol: 40,
  maxPositionSol: 100,
  maxFlips: 6,
  minEntryVol24hUsd: 50_000,
  minEntryDailyYieldPct: 1.0,
  minEntryVol1hUsd: 5000,
  triggerTimeframe: "1h",
  depositCacheTtlSec: 300,
  watchlistTtlHours: 24,
};

export function seedDefaults(db: Database): void {
  const stmt = db.prepare(
    "INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
  );
  const tx = db.transaction(() => {
    for (const [k, v] of Object.entries(DEFAULT_CONFIG)) {
      stmt.run(k, JSON.stringify(v));
    }
  });
  tx();
}

export function getConfig(db: Database): RuntimeConfig {
  const rows = db.prepare("SELECT key, value FROM config").all() as {
    key: string;
    value: string;
  }[];
  const stored: Record<string, unknown> = {};
  for (const r of rows) stored[r.key] = JSON.parse(r.value);
  return { ...DEFAULT_CONFIG, ...stored } as RuntimeConfig;
}

export function setConfig<K extends keyof RuntimeConfig>(
  db: Database,
  key: K,
  value: RuntimeConfig[K],
): void {
  db.prepare(
    "INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, JSON.stringify(value));
}
