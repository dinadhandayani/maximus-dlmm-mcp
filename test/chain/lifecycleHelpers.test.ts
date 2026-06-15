import { expect, test, vi } from "vitest";
import BN from "bn.js";
import {
  solToLamports,
  tokenToLamports,
  strategyTypeFor,
  assertBinArraysExist,
  DLMM_PROGRAM_ID,
} from "../../src/chain/lifecycleHelpers.js";
import { makeTestContext } from "../helpers/chain.js";

test("solToLamports converts SOL to integer lamports BN", () => {
  expect(solToLamports(1.5).toString()).toBe("1500000000");
  expect(solToLamports(0).toString()).toBe("0");
});

test("tokenToLamports respects decimals and floors", () => {
  expect(tokenToLamports(2, 6).toString()).toBe("2000000");
  expect(tokenToLamports(1.2345678, 6).toString()).toBe("1234567");
});

test("strategyTypeFor maps known strategies, throws on unknown", () => {
  const sdk = { StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 } } as any;
  expect(strategyTypeFor(sdk, "spot")).toBe(0);
  expect(strategyTypeFor(sdk, "curve")).toBe(1);
  expect(strategyTypeFor(sdk, "bid_ask")).toBe(2);
  expect(() => strategyTypeFor(sdk, "nope" as any)).toThrow();
});

test("assertBinArraysExist passes when all bin arrays present", async () => {
  const keys = [{}, {}];
  const ctx = makeTestContext({
    sdk: {
      ...makeTestContext().sdk,
      getBinArrayIndexesCoverage: () => [new BN(0), new BN(1)],
      getBinArrayKeysCoverage: () => keys as any,
      BIN_ARRAY_FEE: 0.071,
    } as any,
    connection: { getMultipleAccountsInfo: vi.fn(async () => [{ data: [] }, { data: [] }]) } as any,
  });
  await expect(
    assertBinArraysExist(ctx, "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC", 90, 110),
  ).resolves.toBeUndefined();
});

test("assertBinArraysExist throws when a bin array is missing", async () => {
  const ctx = makeTestContext({
    sdk: {
      ...makeTestContext().sdk,
      getBinArrayIndexesCoverage: () => [new BN(0), new BN(1)],
      getBinArrayKeysCoverage: () => [{}, {}] as any,
      BIN_ARRAY_FEE: 0.071,
    } as any,
    connection: { getMultipleAccountsInfo: vi.fn(async () => [{ data: [] }, null]) } as any,
  });
  await expect(
    assertBinArraysExist(ctx, "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC", 90, 110),
  ).rejects.toThrow(/bin-array/i);
});

test("DLMM_PROGRAM_ID is the mainnet program", () => {
  expect(DLMM_PROGRAM_ID).toBe("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
});
