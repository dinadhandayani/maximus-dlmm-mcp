import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import {
  watchAdd,
  watchRemove,
  getWatch,
  listWatch,
  touchWatch,
} from "../../../src/db/repos/watchlist.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("add / get / remove a watchlist entry", () => {
  watchAdd(db, { pool: "poolA", token: "Meepcat-SOL", triggerVol24hUsd: 50_000 }, 1000);
  const row = getWatch(db, "poolA");
  expect(row?.token).toBe("Meepcat-SOL");
  expect(row?.trigger_vol24h_usd).toBe(50_000);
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
  expect(row?.trigger_vol24h_usd).toBe(0);
});

test("upsert updates mutable fields but preserves original added_at", () => {
  watchAdd(db, { pool: "poolA", reason: "dumping", triggerVol24hUsd: 50_000 }, 1000);
  watchAdd(db, { pool: "poolA", reason: "still dumping", triggerVol24hUsd: 75_000 }, 9999);
  const row = getWatch(db, "poolA");
  expect(row?.reason).toBe("still dumping");
  expect(row?.trigger_vol24h_usd).toBe(75_000);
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
