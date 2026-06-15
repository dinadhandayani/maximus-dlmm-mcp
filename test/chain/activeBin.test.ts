import { expect, test } from "vitest";
import { getActiveBin } from "../../src/chain/activeBin.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmPool } from "../../src/chain/types.js";

function ctxWithPool(pool: DlmmPool) {
  return makeTestContext({
    sdk: {
      DLMM: { create: async () => pool, getAllLbPairPositionsByUser: async () => new Map() },
      StrategyType: { Spot: 0 },
      getBinIdFromPrice: () => 0,
      getPriceOfBinByBinId: () => ({ toString: () => "0" }),
    } as any,
  });
}

test("returns binId and human price", async () => {
  const pool = {
    lbPair: { binStep: 25, tokenXMint: { toString: () => "X" }, tokenYMint: { toString: () => "Y" } },
    getActiveBin: async () => ({ binId: 8388608, price: "1000000000" }),
    fromPricePerLamport: (n: number) => n / 1e9,
  } as unknown as DlmmPool;
  const out = await getActiveBin(ctxWithPool(pool), "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC");
  expect(out.binId).toBe(8388608);
  expect(out.price).toBeCloseTo(1);
});
