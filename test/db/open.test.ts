import { expect, test } from "vitest";
import { openDb } from "../../src/db/open.js";

test("openDb creates all tables", () => {
  const db = openDb(":memory:");
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all() as { name: string }[];
  const names = rows.map((r) => r.name);
  for (const t of [
    "positions",
    "snapshots",
    "decisions",
    "pool_memory",
    "cooldowns",
    "config",
    "token_blacklist",
    "dev_blocklist",
  ]) {
    expect(names).toContain(t);
  }
});

test("openDb is idempotent", () => {
  const db = openDb(":memory:");
  expect(() => openDb(":memory:")).not.toThrow();
  expect(db.pragma("journal_mode", { simple: true })).toBe("memory");
});
