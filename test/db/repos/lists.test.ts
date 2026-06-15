import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import {
  blacklistAdd,
  blacklistRemove,
  isBlacklisted,
  blocklistAdd,
  blocklistRemove,
  isBlocklisted,
} from "../../../src/db/repos/lists.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("token blacklist add/check/remove", () => {
  blacklistAdd(db, "mintX", "rug", 1000);
  expect(isBlacklisted(db, "mintX")).toBe(true);
  blacklistRemove(db, "mintX");
  expect(isBlacklisted(db, "mintX")).toBe(false);
});

test("dev blocklist add/check/remove", () => {
  blocklistAdd(db, "walletY", "serial rugger", 1000);
  expect(isBlocklisted(db, "walletY")).toBe(true);
  blocklistRemove(db, "walletY");
  expect(isBlocklisted(db, "walletY")).toBe(false);
});

test("re-adding updates reason without error", () => {
  blacklistAdd(db, "mintX", "first", 1000);
  blacklistAdd(db, "mintX", "second", 2000);
  expect(isBlacklisted(db, "mintX")).toBe(true);
});
