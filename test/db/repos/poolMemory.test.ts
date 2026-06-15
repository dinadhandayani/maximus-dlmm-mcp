import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import { recordDeploy, recordClose, getPoolMemory } from "../../../src/db/repos/poolMemory.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("recordDeploy increments deploys and sets last_deploy_at", () => {
  recordDeploy(db, "poolA", 1000);
  recordDeploy(db, "poolA", 2000);
  const m = getPoolMemory(db, "poolA");
  expect(m?.deploys).toBe(2);
  expect(m?.last_deploy_at).toBe(2000);
});

test("recordClose tallies wins/losses and sums pnl", () => {
  recordDeploy(db, "poolA", 1000);
  recordClose(db, "poolA", 12);
  recordClose(db, "poolA", -4);
  const m = getPoolMemory(db, "poolA");
  expect(m?.wins).toBe(1);
  expect(m?.losses).toBe(1);
  expect(m?.sum_pnl_pct).toBeCloseTo(8);
});

test("getPoolMemory returns undefined for unknown pool", () => {
  expect(getPoolMemory(db, "ghost")).toBeUndefined();
});
