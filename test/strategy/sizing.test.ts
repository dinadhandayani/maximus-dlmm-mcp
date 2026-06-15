import { expect, test } from "vitest";
import { suggestSizing, sizingGuard, type SizingConfig } from "../../src/strategy/sizing.js";

const cfg: SizingConfig = {
  sizingMode: "flat",
  baseSizeSol: 1,
  compoundFraction: 0.1,
  stage2MinSol: 10,
  stage3MinSol: 100,
  maxWalletFraction: 0.5,
  lowMcapThreshold: 1_000_000,
  lowMcapMaxSol: 40,
  maxPositionSol: 100,
};

test("suggestSizing flat returns baseSizeSol; stages from wallet thresholds", () => {
  expect(suggestSizing(5, cfg)).toMatchObject({ stage: 1, perPositionSol: 1, mode: "flat" });
  expect(suggestSizing(10, cfg).stage).toBe(2);
  expect(suggestSizing(100, cfg).stage).toBe(3);
});

test("suggestSizing compound = walletSol * compoundFraction, clamped to maxWalletFraction", () => {
  const c = { ...cfg, sizingMode: "compound" as const };
  expect(suggestSizing(50, c).perPositionSol).toBeCloseTo(5);
  const greedy = { ...c, compoundFraction: 0.9 };
  expect(suggestSizing(50, greedy).perPositionSol).toBeCloseTo(25);
});

test("sizingGuard happy path", () => {
  expect(sizingGuard(5, 5_000_000, 100, cfg)).toEqual({ ok: true });
});

test("sizingGuard rejects non-positive and over-wallet", () => {
  expect(sizingGuard(0, 5_000_000, 100, cfg).ok).toBe(false);
  expect(sizingGuard(200, 5_000_000, 100, cfg).reason).toMatch(/wallet balance/i);
});

test("sizingGuard enforces maxWalletFraction", () => {
  const r = sizingGuard(60, 5_000_000, 100, cfg);
  expect(r.ok).toBe(false);
  expect(r.reason).toMatch(/maxWalletFraction/i);
});

test("sizingGuard enforces low-mcap cap at the boundary", () => {
  expect(sizingGuard(40, 500_000, 1000, cfg).ok).toBe(true);
  const r = sizingGuard(41, 500_000, 1000, cfg);
  expect(r.ok).toBe(false);
  expect(r.reason).toMatch(/low-mcap/i);
});

test("sizingGuard enforces global maxPositionSol", () => {
  const r = sizingGuard(150, 5_000_000, 10_000, cfg);
  expect(r.ok).toBe(false);
  expect(r.reason).toMatch(/maxPositionSol/i);
});

test("sizingGuard rejects non-finite mcap", () => {
  expect(sizingGuard(5, NaN, 100, cfg).ok).toBe(false);
  expect(sizingGuard(5, Infinity, 100, cfg).ok).toBe(false);
});
