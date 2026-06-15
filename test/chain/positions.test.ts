import { expect, test } from "vitest";
import { getOnChainPositions } from "../../src/chain/positions.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmSdk, LbPairPositions } from "../../src/chain/types.js";

function bn(s: string) {
  return { toString: () => s };
}

function sdkReturning(map: Map<string, LbPairPositions>): DlmmSdk {
  return {
    DLMM: {
      create: async () => {
        throw new Error("not used");
      },
      getAllLbPairPositionsByUser: async () => map,
    },
    StrategyType: { Spot: 0 },
    getBinIdFromPrice: () => 0,
    getPriceOfBinByBinId: () => bn("0"),
  } as unknown as DlmmSdk;
}

test("maps on-chain positions and computes in-range + currentValueSol", async () => {
  const map = new Map<string, LbPairPositions>([
    [
      "PoolA",
      {
        lbPair: { activeId: 100, binStep: 25 },
        tokenX: { mint: { address: { toString: () => "BaseMint" }, decimals: 6 } },
        tokenY: { mint: { address: { toString: () => "So111" }, decimals: 9 } },
        lbPairPositionsData: [
          {
            publicKey: { toString: () => "Pos1" },
            positionData: {
              lowerBinId: 90,
              upperBinId: 110,
              totalXAmount: bn("2000000"),
              totalYAmount: bn("1000000000"),
              feeX: bn("0"),
              feeY: bn("50000000"),
            },
          },
        ],
      },
    ],
  ]);
  const ctx = makeTestContext({ sdk: sdkReturning(map) });
  const out = await getOnChainPositions(ctx, { priceResolver: async () => 0.5 });
  expect(out).toHaveLength(1);
  const p = out[0];
  expect(p.position).toBe("Pos1");
  expect(p.inRange).toBe(true);
  expect(p.baseAmount).toBeCloseTo(2);
  expect(p.quoteAmount).toBeCloseTo(1);
  expect(p.unclaimedFeeQuote).toBeCloseTo(0.05);
  expect(p.currentValueSol).toBeCloseTo(2);
});

test("out of range when active bin outside [lower, upper]", async () => {
  const map = new Map<string, LbPairPositions>([
    [
      "PoolA",
      {
        lbPair: { activeId: 200, binStep: 25 },
        tokenX: { mint: { address: { toString: () => "BaseMint" }, decimals: 6 } },
        tokenY: { mint: { address: { toString: () => "So111" }, decimals: 9 } },
        lbPairPositionsData: [
          {
            publicKey: { toString: () => "Pos1" },
            positionData: {
              lowerBinId: 90, upperBinId: 110,
              totalXAmount: bn("0"), totalYAmount: bn("0"), feeX: bn("0"), feeY: bn("0"),
            },
          },
        ],
      },
    ],
  ]);
  const ctx = makeTestContext({ sdk: sdkReturning(map) });
  const out = await getOnChainPositions(ctx, { priceResolver: async () => 0.5 });
  expect(out[0].inRange).toBe(false);
});
