import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import { appendDecision, recentDecisions } from "../../../src/db/repos/decisions.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("append + read newest-first, parses metrics", () => {
  appendDecision(db, { ts: 1, actor: "harness", action: "deploy_position", pool: "poolA", position_id: "p1", summary: "open", reason: "high yield", metrics: { score: 88 } });
  appendDecision(db, { ts: 2, actor: "guardian", action: "close_position", pool: "poolA", position_id: "p1", summary: "stop loss", reason: "pnl -15%", metrics: { pnl: -15 } });
  const rows = recentDecisions(db, 10);
  expect(rows.map((r) => r.action)).toEqual(["close_position", "deploy_position"]);
  expect(rows[0].metrics).toEqual({ pnl: -15 });
});

test("limit caps results", () => {
  for (let i = 0; i < 5; i++) {
    appendDecision(db, { ts: i, actor: "guardian", action: "snapshot", pool: null, position_id: null, summary: "", reason: "", metrics: {} });
  }
  expect(recentDecisions(db, 2)).toHaveLength(2);
});
