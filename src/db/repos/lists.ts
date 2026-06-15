import type { Database } from "better-sqlite3";

export function blacklistAdd(db: Database, mint: string, reason: string, ts: number): void {
  db.prepare(
    `INSERT INTO token_blacklist (mint, reason, created_at) VALUES (?, ?, ?)
     ON CONFLICT(mint) DO UPDATE SET reason = excluded.reason`,
  ).run(mint, reason, ts);
}

export function blacklistRemove(db: Database, mint: string): void {
  db.prepare("DELETE FROM token_blacklist WHERE mint = ?").run(mint);
}

export function isBlacklisted(db: Database, mint: string): boolean {
  return db.prepare("SELECT 1 FROM token_blacklist WHERE mint = ?").get(mint) !== undefined;
}

export function blocklistAdd(db: Database, wallet: string, reason: string, ts: number): void {
  db.prepare(
    `INSERT INTO dev_blocklist (wallet, reason, created_at) VALUES (?, ?, ?)
     ON CONFLICT(wallet) DO UPDATE SET reason = excluded.reason`,
  ).run(wallet, reason, ts);
}

export function blocklistRemove(db: Database, wallet: string): void {
  db.prepare("DELETE FROM dev_blocklist WHERE wallet = ?").run(wallet);
}

export function isBlocklisted(db: Database, wallet: string): boolean {
  return db.prepare("SELECT 1 FROM dev_blocklist WHERE wallet = ?").get(wallet) !== undefined;
}
