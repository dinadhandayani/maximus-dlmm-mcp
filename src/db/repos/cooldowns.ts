import type { Database } from "better-sqlite3";

export function setCooldown(db: Database, baseMint: string, expiresAt: number, reason: string): void {
  db.prepare(
    `INSERT INTO cooldowns (base_mint, expires_at, reason) VALUES (?, ?, ?)
     ON CONFLICT(base_mint) DO UPDATE SET expires_at = excluded.expires_at, reason = excluded.reason`,
  ).run(baseMint, expiresAt, reason);
}

export function isOnCooldown(db: Database, baseMint: string, now: number): boolean {
  const row = db.prepare("SELECT expires_at FROM cooldowns WHERE base_mint = ?").get(baseMint) as
    | { expires_at: number }
    | undefined;
  return row !== undefined && row.expires_at > now;
}

export function activeCooldownMints(db: Database, now: number): string[] {
  const rows = db
    .prepare("SELECT base_mint FROM cooldowns WHERE expires_at > ? ORDER BY base_mint")
    .all(now) as { base_mint: string }[];
  return rows.map((r) => r.base_mint);
}

// Legacy alias for compatibility during migration
export const activeCooldownPools = activeCooldownMints;
