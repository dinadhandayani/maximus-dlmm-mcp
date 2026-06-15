import Database from "better-sqlite3";
import type { Database as Db } from "better-sqlite3";
import { applySchema } from "./schema.js";

export function openDb(path: string): Db {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  // FKs not declared yet (cross-table refs are intentionally loose); pragma kept for when they are.
  db.pragma("foreign_keys = ON");
  applySchema(db);
  return db;
}
