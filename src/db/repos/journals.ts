import type { Database } from "better-sqlite3";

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

export interface UpsertJournalInput {
  date: string;
  wins: string;
  losses: string;
  patterns: string;
  lessons: string;
  market_ctx: string;
}

export function upsertJournal(db: Database, j: UpsertJournalInput): void {
  db.prepare(
    `INSERT INTO journals (date, wins, losses, patterns, lessons, market_ctx, created_at)
     VALUES (@date, @wins, @losses, @patterns, @lessons, @market_ctx, @created_at)
     ON CONFLICT(date) DO UPDATE SET
       wins = excluded.wins, losses = excluded.losses,
       patterns = excluded.patterns, lessons = excluded.lessons,
       market_ctx = excluded.market_ctx`,
  ).run({ ...j, created_at: Date.now() });
}

export function recentJournals(db: Database, limit: number): JournalRow[] {
  return db.prepare(
    "SELECT * FROM journals ORDER BY date DESC LIMIT ?",
  ).all(limit) as JournalRow[];
}

export function journalsSince(db: Database, sinceMs: number): JournalRow[] {
  return db.prepare(
    "SELECT * FROM journals WHERE created_at >= ? ORDER BY date DESC",
  ).all(sinceMs) as JournalRow[];
}
