import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import { applySchema } from "../../../src/db/schema.js";
import {
  watchAdd,
  watchRemove,
  getWatch,
  listWatch,
  touchWatch,
  pruneStaleWatch,
} from "../../../src/db/repos/watchlist.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("add / get / remove a watchlist entry", () => {
  watchAdd(db, { pool: "poolA", token: "Meepcat-SOL", triggerVolUsd: 50_000 }, 1000);
  const row = getWatch(db, "poolA");
  expect(row?.token).toBe("Meepcat-SOL");
  expect(row?.trigger_vol_usd).toBe(50_000);
  expect(row?.added_at).toBe(1000);
  expect(row?.last_checked_at).toBeNull();
  watchRemove(db, "poolA");
  expect(getWatch(db, "poolA")).toBeUndefined();
});

test("defaults: omitted optional fields store empty/zero", () => {
  watchAdd(db, { pool: "poolB" }, 2000);
  const row = getWatch(db, "poolB");
  expect(row?.token).toBe("");
  expect(row?.base_mint).toBe("");
  expect(row?.reason).toBe("");
  expect(row?.note).toBe("");
  expect(row?.trigger_vol_usd).toBe(0);
});

test("upsert updates mutable fields but preserves original added_at", () => {
  watchAdd(db, { pool: "poolA", reason: "dumping", triggerVolUsd: 50_000 }, 1000);
  watchAdd(db, { pool: "poolA", reason: "still dumping", triggerVolUsd: 75_000 }, 9999);
  const row = getWatch(db, "poolA");
  expect(row?.reason).toBe("still dumping");
  expect(row?.trigger_vol_usd).toBe(75_000);
  expect(row?.added_at).toBe(1000); // unchanged on conflict
});

test("listWatch returns entries ordered by added_at ascending", () => {
  watchAdd(db, { pool: "second" }, 2000);
  watchAdd(db, { pool: "first" }, 1000);
  const rows = listWatch(db);
  expect(rows.map((r) => r.pool)).toEqual(["first", "second"]);
});

test("touchWatch stamps last_checked_at", () => {
  watchAdd(db, { pool: "poolA" }, 1000);
  touchWatch(db, "poolA", 5555);
  expect(getWatch(db, "poolA")?.last_checked_at).toBe(5555);
});

test("pruneStaleWatch removes only entries older than the cutoff, returns removed pools", () => {
  watchAdd(db, { pool: "old1" }, 1000);
  watchAdd(db, { pool: "old2" }, 2000);
  watchAdd(db, { pool: "fresh" }, 9000);
  const removed = pruneStaleWatch(db, 5000); // cutoff: added_at < 5000
  expect(removed.sort()).toEqual(["old1", "old2"]);
  expect(listWatch(db).map((r) => r.pool)).toEqual(["fresh"]);
});

test("pruneStaleWatch returns empty and deletes nothing when all fresh", () => {
  watchAdd(db, { pool: "a" }, 8000);
  expect(pruneStaleWatch(db, 5000)).toEqual([]);
  expect(listWatch(db)).toHaveLength(1);
});

test("migration renames trigger_vol24h_usd to trigger_vol_usd on a pre-existing table", () => {
  const fresh = new (require("better-sqlite3"))(":memory:");
  fresh.exec(`CREATE TABLE watchlist (
    pool TEXT PRIMARY KEY, token TEXT NOT NULL DEFAULT '', base_mint TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '', trigger_vol24h_usd REAL NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '', added_at INTEGER NOT NULL, last_checked_at INTEGER);`);
  applySchema(fresh); // must not throw; renames the column
  const cols = (fresh.prepare("PRAGMA table_info(watchlist)").all() as { name: string }[]).map((c) => c.name);
  expect(cols).toContain("trigger_vol_usd");
  expect(cols).not.toContain("trigger_vol24h_usd");
});
