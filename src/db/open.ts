import Database from "better-sqlite3";
import type { Database as Db } from "better-sqlite3";
import { applySchema } from "./schema.js";

export function openDb(path: string): Db {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  applySchema(db);
  return db;
}
