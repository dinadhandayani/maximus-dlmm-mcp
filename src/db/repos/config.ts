import type { Database } from "better-sqlite3";

export interface RuntimeConfig {
  slPct: number;            // stop-loss trigger (negative pct)
  trailingDropPct: number;  // trailing TP drop from peak
  oorWaitMinutes: number;   // minutes out-of-range before rebalance
  lowYieldThreshold: number; // min fee/tvl 24h
  lowYieldGraceMinutes: number; // min position age before LOW_YIELD can fire
  rebalanceSlippageBps: number;
  lowYieldCooldownMs: number;
  repeatOorCooldownMs: number;
  guardianIntervalMs: number;
}

export const DEFAULT_CONFIG: RuntimeConfig = {
  slPct: -20,
  trailingDropPct: 7,
  oorWaitMinutes: 30,
  lowYieldThreshold: 0.05,
  lowYieldGraceMinutes: 60,
  rebalanceSlippageBps: 100,
  lowYieldCooldownMs: 4 * 60 * 60 * 1000,
  repeatOorCooldownMs: 12 * 60 * 60 * 1000,
  guardianIntervalMs: 90 * 1000,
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
