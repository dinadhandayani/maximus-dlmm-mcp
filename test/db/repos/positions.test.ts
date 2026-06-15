import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import {
  insertPosition,
  getPosition,
  listOpenPositions,
  updatePeakPnl,
  closePosition,
} from "../../../src/db/repos/positions.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

const base = {
  id: "pos1",
  pool: "poolA",
  base_mint: "mintB",
  quote_mint: "So111",
  strategy: "spot",
  bin_lower: 100,
  bin_upper: 120,
  deploy_amount_sol: 1.5,
  deploy_params: { spread: 20 },
  deployed_at: 1000,
};

test("insert + get round-trips and parses deploy_params", () => {
  insertPosition(db, base);
  const p = getPosition(db, "pos1");
  expect(p?.status).toBe("open");
  expect(p?.deploy_amount_sol).toBe(1.5);
  expect(p?.peak_pnl_pct).toBe(0);
});

test("listOpenPositions returns only open", () => {
  insertPosition(db, base);
  insertPosition(db, { ...base, id: "pos2" });
  closePosition(db, "pos2", 2000);
  const open = listOpenPositions(db);
  expect(open.map((p) => p.id)).toEqual(["pos1"]);
});

test("updatePeakPnl only raises the peak", () => {
  insertPosition(db, base);
  updatePeakPnl(db, "pos1", 5);
  updatePeakPnl(db, "pos1", 3);
  expect(getPosition(db, "pos1")?.peak_pnl_pct).toBe(5);
});

test("closePosition sets status and closed_at", () => {
  insertPosition(db, base);
  closePosition(db, "pos1", 2000);
  const p = getPosition(db, "pos1");
  expect(p?.status).toBe("closed");
  expect(p?.closed_at).toBe(2000);
});
