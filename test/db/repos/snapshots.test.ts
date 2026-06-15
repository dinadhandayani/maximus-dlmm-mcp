import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import { insertSnapshot, latestSnapshot, recentSnapshots } from "../../../src/db/repos/snapshots.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("latestSnapshot returns the most recent by ts", () => {
  insertSnapshot(db, { position_id: "p1", ts: 100, pnl_pct: 1, active_bin: 10, in_range: true, fees_sol: 0 });
  insertSnapshot(db, { position_id: "p1", ts: 200, pnl_pct: 4, active_bin: 11, in_range: false, fees_sol: 0.1 });
  const s = latestSnapshot(db, "p1");
  expect(s?.pnl_pct).toBe(4);
  expect(s?.in_range).toBe(0);
});

test("recentSnapshots respects limit and ordering (newest first)", () => {
  for (let i = 0; i < 5; i++) {
    insertSnapshot(db, { position_id: "p1", ts: i, pnl_pct: i, active_bin: 0, in_range: true, fees_sol: 0 });
  }
  const rows = recentSnapshots(db, "p1", 2);
  expect(rows.map((r) => r.ts)).toEqual([4, 3]);
});
