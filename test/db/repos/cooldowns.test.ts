import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import { setCooldown, isOnCooldown, activeCooldownPools } from "../../../src/db/repos/cooldowns.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("isOnCooldown true before expiry, false after", () => {
  setCooldown(db, "poolA", 5000, "low_yield");
  expect(isOnCooldown(db, "poolA", 4999)).toBe(true);
  expect(isOnCooldown(db, "poolA", 5000)).toBe(false);
  expect(isOnCooldown(db, "poolA", 5001)).toBe(false);
});

test("setCooldown upserts (latest expiry wins)", () => {
  setCooldown(db, "poolA", 5000, "low_yield");
  setCooldown(db, "poolA", 9000, "repeat_oor");
  expect(isOnCooldown(db, "poolA", 8000)).toBe(true);
});

test("activeCooldownPools lists only unexpired", () => {
  setCooldown(db, "poolA", 5000, "x");
  setCooldown(db, "poolB", 1000, "y");
  expect(activeCooldownPools(db, 3000)).toEqual(["poolA"]);
});

test("unknown pool is not on cooldown", () => {
  expect(isOnCooldown(db, "ghost", 0)).toBe(false);
});
