import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { applySchema } from "../../src/db/schema.js";
import { insertPosition, getPosition, incrementClaimedFees } from "../../src/db/repos/positions.js";

function freshDb() {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

function insert(db: ReturnType<typeof freshDb>) {
  insertPosition(db, {
    id: "p1", pool: "pool1", base_mint: "B", quote_mint: "Q", strategy: "s",
    bin_lower: 0, bin_upper: 10, deploy_amount_sol: 1, deploy_params: {}, deployed_at: 0,
  });
}

describe("claimed_fees_sol", () => {
  it("defaults to 0 on insert", () => {
    const db = freshDb();
    insert(db);
    expect(getPosition(db, "p1")!.claimed_fees_sol).toBe(0);
  });

  it("accumulates via incrementClaimedFees", () => {
    const db = freshDb();
    insert(db);
    incrementClaimedFees(db, "p1", 0.3);
    incrementClaimedFees(db, "p1", 0.2);
    expect(getPosition(db, "p1")!.claimed_fees_sol).toBeCloseTo(0.5, 9);
  });

  it("migration adds the column to a pre-existing positions table", () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE positions (
      id TEXT PRIMARY KEY, pool TEXT NOT NULL, base_mint TEXT NOT NULL, quote_mint TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', strategy TEXT NOT NULL, bin_lower INTEGER NOT NULL,
      bin_upper INTEGER NOT NULL, deploy_amount_sol REAL NOT NULL, deploy_params TEXT NOT NULL DEFAULT '{}',
      peak_pnl_pct REAL NOT NULL DEFAULT 0, deployed_at INTEGER NOT NULL, closed_at INTEGER);`);
    applySchema(db); // must not throw; must add the column
    const cols = (db.prepare("PRAGMA table_info(positions)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("claimed_fees_sol");
  });
});
