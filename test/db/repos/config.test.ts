import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import { seedDefaults, getConfig, setConfig, DEFAULT_CONFIG } from "../../../src/db/repos/config.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("seedDefaults populates all defaults", () => {
  seedDefaults(db);
  const cfg = getConfig(db);
  expect(cfg.slPct).toBe(DEFAULT_CONFIG.slPct);
  expect(cfg.oorWaitMinutes).toBe(DEFAULT_CONFIG.oorWaitMinutes);
});

test("seedDefaults does not overwrite existing values", () => {
  seedDefaults(db);
  setConfig(db, "slPct", -30);
  seedDefaults(db);
  expect(getConfig(db).slPct).toBe(-30);
});

test("setConfig overrides a single key", () => {
  seedDefaults(db);
  setConfig(db, "trailingDropPct", 9);
  expect(getConfig(db).trailingDropPct).toBe(9);
});

test("DEFAULT_CONFIG includes lowYieldGraceMinutes and it seeds", () => {
  expect(DEFAULT_CONFIG.lowYieldGraceMinutes).toBe(60);
  seedDefaults(db);
  expect(getConfig(db).lowYieldGraceMinutes).toBe(60);
});

test("sizing defaults seed and sizingMode round-trips as a string", () => {
  expect(DEFAULT_CONFIG.sizingMode).toBe("flat");
  expect(DEFAULT_CONFIG.lowMcapMaxSol).toBe(40);
  expect(DEFAULT_CONFIG.maxWalletFraction).toBe(0.5);
  seedDefaults(db);
  expect(getConfig(db).baseSizeSol).toBe(1);
  setConfig(db, "sizingMode", "compound");
  expect(getConfig(db).sizingMode).toBe("compound");
});

test("maxFlips default seeds", () => {
  expect(DEFAULT_CONFIG.maxFlips).toBe(6);
  seedDefaults(db);
  expect(getConfig(db).maxFlips).toBe(6);
});

test("depositCacheTtlSec defaults to 300", () => {
  seedDefaults(db);
  expect(getConfig(db).depositCacheTtlSec).toBe(300);
});

test("trailingMinExitPct defaults to 0", () => {
  seedDefaults(db);
  expect(getConfig(db).trailingMinExitPct).toBe(0);
});

test("minEntryVol1hUsd and triggerTimeframe defaults", () => {
  seedDefaults(db);
  const c = getConfig(db);
  expect(c.minEntryVol1hUsd).toBe(5000);
  expect(c.triggerTimeframe).toBe("1h");
});

test("minSwapSol defaults to 0.01", () => {
  seedDefaults(db);
  expect(getConfig(db).minSwapSol).toBe(0.01);
});
