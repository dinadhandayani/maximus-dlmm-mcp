import { expect, test, vi } from "vitest";
import { deployPosition } from "../../src/chain/deploy.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmPool } from "../../src/chain/types.js";

const POOL = "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC";

function makePool(over: Partial<DlmmPool> = {}): DlmmPool {
  return {
    lbPair: { binStep: 25, tokenXMint: { toString: () => "BaseMint" }, tokenYMint: { toString: () => "So111" } },
    getActiveBin: async () => ({ binId: 100, price: "1000000000" }),
    fromPricePerLamport: (n: number) => n / 1e9,
    initializePositionAndAddLiquidityByStrategy: vi.fn(async () => ({}) as any),
    addLiquidityByStrategyChunkable: vi.fn(async () => [{}] as any),
    createExtendedEmptyPosition: vi.fn(async () => [{}] as any),
    ...over,
  } as unknown as DlmmPool;
}

function ctxWith(pool: DlmmPool, over = {}) {
  const base = makeTestContext(over);
  return makeTestContext({
    ...over,
    sdk: {
      ...base.sdk,
      DLMM: { ...base.sdk.DLMM, create: async () => pool },
      StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 },
      getBinArrayKeysCoverage: () => [{}, {}] as any,
      getBinArrayIndexesCoverage: () => [],
      BIN_ARRAY_FEE: 0.071,
    } as any,
    connection: { getMultipleAccountsInfo: vi.fn(async () => [{ data: [] }, { data: [] }]) } as any,
  });
}

const deployArgs = { poolAddress: POOL, strategy: "spot" as const, amountSol: 1, binsBelow: 10, binsAbove: 10 };

test("dry run: computes range, runs preflight, does NOT send", async () => {
  const pool = makePool();
  const sendTx = vi.fn();
  const ctx = ctxWith(pool, { dryRun: true, sendTx });
  const out = await deployPosition(ctx, deployArgs);
  expect(out.dryRun).toBe(true);
  expect(out.lowerBinId).toBe(90);
  expect(out.upperBinId).toBe(110);
  expect(sendTx).not.toHaveBeenCalled();
});

test("standard path (<=69 bins): initializePositionAndAddLiquidityByStrategy + signs with new position", async () => {
  const pool = makePool();
  const sendTx = vi.fn(async () => "SIG");
  const ctx = ctxWith(pool, { dryRun: false, sendTx });
  const out = await deployPosition(ctx, deployArgs);
  expect(out.success).toBe(true);
  expect(out.position).toBeTruthy();
  expect(pool.initializePositionAndAddLiquidityByStrategy).toHaveBeenCalledTimes(1);
  expect(sendTx).toHaveBeenCalledTimes(1);
  expect(((sendTx.mock.calls[0] as unknown[])[1] as unknown[]).length).toBe(2);
  const params = (pool.initializePositionAndAddLiquidityByStrategy as any).mock.calls[0][0];
  expect(params.totalYAmount.toString()).toBe("1000000000");
  expect(params.strategy.strategyType).toBe(0);
});

test("wide path (>69 bins): createExtendedEmptyPosition + addLiquidityByStrategyChunkable", async () => {
  const pool = makePool();
  const sendTx = vi.fn(async () => "SIG");
  const ctx = ctxWith(pool, { dryRun: false, sendTx });
  const out = await deployPosition(ctx, { ...deployArgs, binsBelow: 40, binsAbove: 40 });
  expect(out.success).toBe(true);
  expect(pool.createExtendedEmptyPosition).toHaveBeenCalledTimes(1);
  expect(pool.addLiquidityByStrategyChunkable).toHaveBeenCalledTimes(1);
  expect(pool.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();
});

test("preflight failure (missing bin array) returns {success:false}, no send", async () => {
  const pool = makePool();
  const sendTx = vi.fn();
  const ctx = ctxWith(pool, { dryRun: false, sendTx });
  (ctx.connection.getMultipleAccountsInfo as any) = vi.fn(async () => [{ data: [] }, null]);
  const out = await deployPosition(ctx, deployArgs);
  expect(out.success).toBe(false);
  expect(out.error).toMatch(/bin-array/i);
  expect(sendTx).not.toHaveBeenCalled();
});

test("wide-path partial failure still returns the orphaned position pubkey", async () => {
  const pool = makePool({
    createExtendedEmptyPosition: vi.fn(async () => [{}] as any),
    addLiquidityByStrategyChunkable: vi.fn(async () => { throw new Error("add liq failed"); }),
  });
  const sendTx = vi.fn(async () => "SIG");
  const ctx = ctxWith(pool, { dryRun: false, sendTx });
  const out = await deployPosition(ctx, { ...deployArgs, binsBelow: 40, binsAbove: 40 });
  expect(out.success).toBe(false);
  expect(out.position).toBeTruthy(); // orphaned position recoverable by the guardian
});
