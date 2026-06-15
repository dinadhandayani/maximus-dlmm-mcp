import type { Database } from "better-sqlite3";

export function setCooldown(db: Database, pool: string, expiresAt: number, reason: string): void {
  db.prepare(
    `INSERT INTO cooldowns (pool, expires_at, reason) VALUES (?, ?, ?)
     ON CONFLICT(pool) DO UPDATE SET expires_at = excluded.expires_at, reason = excluded.reason`,
  ).run(pool, expiresAt, reason);
}

export function isOnCooldown(db: Database, pool: string, now: number): boolean {
  const row = db.prepare("SELECT expires_at FROM cooldowns WHERE pool = ?").get(pool) as
    | { expires_at: number }
    | undefined;
  return row !== undefined && row.expires_at > now;
}

export function activeCooldownPools(db: Database, now: number): string[] {
  const rows = db
    .prepare("SELECT pool FROM cooldowns WHERE expires_at > ? ORDER BY pool")
    .all(now) as { pool: string }[];
  return rows.map((r) => r.pool);
}
