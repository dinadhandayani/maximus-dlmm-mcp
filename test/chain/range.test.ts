import { expect, test } from "vitest";
import { computeBinRange } from "../../src/chain/range.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmPool } from "../../src/chain/types.js";

function ctxWith(pool: DlmmPool) {
  return makeTestContext({
    sdk: {
      DLMM: { create: async () => pool, getAllLbPairPositionsByUser: async () => new Map() },
      StrategyType: { Spot: 0 },
      getBinIdFromPrice: (price: number) => Math.round(price * 1000),
      getPriceOfBinByBinId: () => ({ toString: () => "0" }),
      getBinArrayIndexesCoverage: () => [],
      getBinArrayKeysCoverage: () => [],
      BIN_ARRAY_FEE: 0.071,
    } as any,
  });
}

const POOL = "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC";

function pool(): DlmmPool {
  return {
    lbPair: { binStep: 100, tokenXMint: { toString: () => "X" }, tokenYMint: { toString: () => "Y" } },
    getActiveBin: async () => ({ binId: 1000, price: "1" }),
    fromPricePerLamport: (n: number) => n,
  } as unknown as DlmmPool;
}

test("-85% / 0% → wide range below active, none above", async () => {
  const r = await computeBinRange(ctxWith(pool()), POOL, -85, 0);
  expect(r.binsBelow).toBe(850);
  expect(r.binsAbove).toBe(0);
  expect(r.minBinId).toBe(150);
  expect(r.maxBinId).toBe(1000);
});

test("symmetric range yields bins on both sides", async () => {
  const r = await computeBinRange(ctxWith(pool()), POOL, -10, 10);
  expect(r.binsBelow).toBe(100);
  expect(r.binsAbove).toBe(100);
});

test("never returns negative bins", async () => {
  const r = await computeBinRange(ctxWith(pool()), POOL, 5, 10);
  expect(r.binsBelow).toBe(0);
});
