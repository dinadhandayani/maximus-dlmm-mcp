import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import {
  getScreeningConfig,
  setScreeningConfig,
  validateScreeningValue,
} from "../../../src/db/repos/screeningConfig.js";
import { DEFAULT_SCREENING_CONFIG } from "../../../src/screening/types.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("getScreeningConfig returns defaults when nothing stored", () => {
  expect(getScreeningConfig(db)).toEqual(DEFAULT_SCREENING_CONFIG);
});

test("setScreeningConfig overrides a single numeric key", () => {
  setScreeningConfig(db, "minMcap", 50_000);
  const cfg = getScreeningConfig(db);
  expect(cfg.minMcap).toBe(50_000);
  // other keys untouched
  expect(cfg.maxMcap).toBe(DEFAULT_SCREENING_CONFIG.maxMcap);
});

test("setScreeningConfig round-trips a nullable key set to null", () => {
  setScreeningConfig(db, "maxTvl", null);
  expect(getScreeningConfig(db).maxTvl).toBeNull();
});

test("setScreeningConfig round-trips an array key", () => {
  setScreeningConfig(db, "blockedLaunchpads", ["pump.fun", "moonshot"]);
  expect(getScreeningConfig(db).blockedLaunchpads).toEqual(["pump.fun", "moonshot"]);
});

test("screening config keys do not collide with runtime config keys", () => {
  // a runtime key like slPct must not leak into screening config
  setScreeningConfig(db, "minTvl", 1);
  const rows = db.prepare("SELECT key FROM config").all() as { key: string }[];
  expect(rows.every((r) => r.key.startsWith("screening."))).toBe(true);
});

test("validateScreeningValue rejects unknown key", () => {
  const r = validateScreeningValue("nope", 1);
  expect(r.ok).toBe(false);
});

test("validateScreeningValue requires finite number for numeric key", () => {
  expect(validateScreeningValue("minMcap", "x").ok).toBe(false);
  expect(validateScreeningValue("minMcap", Number.NaN).ok).toBe(false);
  expect(validateScreeningValue("minMcap", 1000).ok).toBe(true);
});

test("validateScreeningValue allows null or number for nullable key", () => {
  expect(validateScreeningValue("maxTvl", null).ok).toBe(true);
  expect(validateScreeningValue("maxTvl", 200_000).ok).toBe(true);
  expect(validateScreeningValue("maxTvl", "x").ok).toBe(false);
});

test("validateScreeningValue requires non-empty string for string key", () => {
  expect(validateScreeningValue("timeframe", "1h").ok).toBe(true);
  expect(validateScreeningValue("timeframe", "").ok).toBe(false);
  expect(validateScreeningValue("timeframe", 5).ok).toBe(false);
});

test("validateScreeningValue requires array of strings for array key", () => {
  expect(validateScreeningValue("blockedLaunchpads", ["a"]).ok).toBe(true);
  expect(validateScreeningValue("blockedLaunchpads", []).ok).toBe(true);
  expect(validateScreeningValue("blockedLaunchpads", [1]).ok).toBe(false);
  expect(validateScreeningValue("blockedLaunchpads", "a").ok).toBe(false);
});

test("validateScreeningValue requires boolean for boolean key (anti-poison)", () => {
  expect(validateScreeningValue("solQuoteOnly", true).ok).toBe(true);
  expect(validateScreeningValue("solQuoteOnly", false).ok).toBe(true);
  expect(validateScreeningValue("solQuoteOnly", "true").ok).toBe(false);
  expect(validateScreeningValue("solQuoteOnly", 1).ok).toBe(false);
});

test("setScreeningConfig round-trips the boolean key", () => {
  setScreeningConfig(db, "solQuoteOnly", false);
  expect(getScreeningConfig(db).solQuoteOnly).toBe(false);
});
