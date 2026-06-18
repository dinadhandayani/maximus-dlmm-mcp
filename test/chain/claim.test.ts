import { expect, test, vi } from "vitest";
import { claimFees } from "../../src/chain/claim.js";
import { makeTestContext } from "../helpers/chain.js";
import { SOL_MINT } from "../../src/chain/context.js";
import type { DlmmPool } from "../../src/chain/types.js";
import * as balancesMod from "../../src/chain/balances.js";
import * as swapMod from "../../src/chain/swap.js";

const POOL = "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC";
const POS = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const BASE = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function poolMock(over: Partial<DlmmPool> = {}): DlmmPool {
  return {
    getPosition: vi.fn(async () => ({ publicKey: { toString: () => POS }, positionData: {} })),
    claimSwapFee: vi.fn(async () => [{}]), // one tx -> claimed:true
    getActiveBin: vi.fn(async () => ({ binId: 5, price: { toString: () => "0.1" } })),
    fromPricePerLamport: (n: number) => n, // price in SOL = 0.1
    ...over,
  } as unknown as DlmmPool;
}

function ctxWith(pool: DlmmPool, over = {}) {
  const base = makeTestContext(over);
  return makeTestContext({
    ...over,
    sdk: { ...base.sdk, DLMM: { ...base.sdk.DLMM, create: async () => pool } } as any,
  });
}

function balPair(before: number, after: number) {
  const getBal = vi.spyOn(balancesMod, "getWalletBalances");
  getBal.mockResolvedValueOnce({ wallet: "w", solBalance: 0, tokens: [{ mint: BASE, amount: before, decimals: 6, usd: null }] });
  getBal.mockResolvedValueOnce({ wallet: "w", solBalance: 0, tokens: [{ mint: BASE, amount: after, decimals: 6, usd: null }] });
  return getBal;
}

test("dry run: no claim, no swap", async () => {
  const swapSpy = vi.spyOn(swapMod, "swapToken");
  const ctx = ctxWith(poolMock(), { dryRun: true, sendTx: vi.fn() });
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE });
  expect(out.dryRun).toBe(true);
  expect(swapSpy).not.toHaveBeenCalled();
  swapSpy.mockRestore();
});

test("freed value >= minSwapSol: swaps the freed delta to SOL", async () => {
  const ctx = ctxWith(poolMock(), { dryRun: false, sendTx: vi.fn(async () => "SIG") });
  const getBal = balPair(10, 30); // freed = 20 base; value = 20 * 0.1 = 2.0 SOL
  const swapSpy = vi.spyOn(swapMod, "swapToken").mockResolvedValue({ success: true, amountOut: 1.9 } as any);
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, minSwapSol: 0.01 });
  expect(out.autoSwapped).toBe(true);
  expect(out.solReceived).toBe(1.9);
  expect(swapSpy).toHaveBeenCalledTimes(1);
  expect(swapSpy.mock.calls[0][1].amount).toBe(20); // freed delta, not 30
  expect(swapSpy.mock.calls[0][1].outputMint).toBe(SOL_MINT);
  getBal.mockRestore();
  swapSpy.mockRestore();
});

test("polls for the freed delta to settle before swapping (indexer lag)", async () => {
  const ctx = ctxWith(poolMock(), { dryRun: false, sendTx: vi.fn(async () => "SIG") });
  const getBal = vi.spyOn(balancesMod, "getWalletBalances");
  getBal
    .mockResolvedValueOnce({ wallet: "w", solBalance: 0, tokens: [{ mint: BASE, amount: 10, decimals: 6, usd: null }] }) // before
    .mockResolvedValueOnce({ wallet: "w", solBalance: 0, tokens: [{ mint: BASE, amount: 10, decimals: 6, usd: null }] }) // after #1: indexer lag
    .mockResolvedValueOnce({ wallet: "w", solBalance: 0, tokens: [{ mint: BASE, amount: 30, decimals: 6, usd: null }] }); // after #2: settled
  const swapSpy = vi.spyOn(swapMod, "swapToken").mockResolvedValue({ success: true, amountOut: 1.9 } as any);
  const sleep = vi.fn(async () => {});
  const out = await claimFees(ctx, {
    positionAddress: POS,
    poolAddress: POOL,
    baseMint: BASE,
    minSwapSol: 0.01,
    settle: { delayMs: 0, sleep },
  });
  expect(out.autoSwapped).toBe(true);
  expect(swapSpy).toHaveBeenCalledTimes(1);
  expect(swapSpy.mock.calls[0][1].amount).toBe(20); // freed delta seen only after the poll settles
  expect(sleep).toHaveBeenCalled();
  getBal.mockRestore();
  swapSpy.mockRestore();
});

test("freed value < minSwapSol: skips swap, claim still succeeds", async () => {
  const ctx = ctxWith(poolMock(), { dryRun: false, sendTx: vi.fn(async () => "SIG") });
  const getBal = balPair(10, 10.05); // freed 0.05 base * 0.1 = 0.005 SOL < 0.01
  const swapSpy = vi.spyOn(swapMod, "swapToken");
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, minSwapSol: 0.01 });
  expect(out.success).toBe(true);
  expect(out.autoSwapped).toBeUndefined();
  expect(out.swapSkipped).toBe("below minSwapSol");
  expect(swapSpy).not.toHaveBeenCalled();
  getBal.mockRestore();
  swapSpy.mockRestore();
});

test("skipSwap: never swaps", async () => {
  const ctx = ctxWith(poolMock(), { dryRun: false, sendTx: vi.fn(async () => "SIG") });
  const swapSpy = vi.spyOn(swapMod, "swapToken");
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, skipSwap: true, minSwapSol: 0 });
  expect(out.success).toBe(true);
  expect(swapSpy).not.toHaveBeenCalled();
  swapSpy.mockRestore();
});

test("baseMint == SOL: no swap", async () => {
  const ctx = ctxWith(poolMock(), { dryRun: false, sendTx: vi.fn(async () => "SIG") });
  const swapSpy = vi.spyOn(swapMod, "swapToken");
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: SOL_MINT });
  expect(out.success).toBe(true);
  expect(swapSpy).not.toHaveBeenCalled();
  swapSpy.mockRestore();
});

test("no fee txs (claimed:false): no swap", async () => {
  const ctx = ctxWith(poolMock({ claimSwapFee: vi.fn(async () => []) }), { dryRun: false, sendTx: vi.fn() });
  const getBal = vi.spyOn(balancesMod, "getWalletBalances").mockResolvedValue({ wallet: "w", solBalance: 0, tokens: [] });
  const swapSpy = vi.spyOn(swapMod, "swapToken");
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE });
  expect(out.claimed).toBe(false);
  expect(swapSpy).not.toHaveBeenCalled();
  getBal.mockRestore();
  swapSpy.mockRestore();
});

test("swap failure: claim still success, swapSkipped set", async () => {
  const ctx = ctxWith(poolMock(), { dryRun: false, sendTx: vi.fn(async () => "SIG") });
  const getBal = balPair(10, 30);
  const swapSpy = vi.spyOn(swapMod, "swapToken").mockRejectedValue(new Error("jup down"));
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, minSwapSol: 0.01 });
  expect(out.success).toBe(true);
  expect(out.swapSkipped).toBe("swap error");
  getBal.mockRestore();
  swapSpy.mockRestore();
});

test("swap returns success:false: claim still success, swapSkipped set", async () => {
  const ctx = ctxWith(poolMock(), { dryRun: false, sendTx: vi.fn(async () => "SIG") });
  const getBal = balPair(10, 30);
  const swapSpy = vi.spyOn(swapMod, "swapToken").mockResolvedValue({ success: false, error: "no route" } as any);
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, minSwapSol: 0.01 });
  expect(out.success).toBe(true);
  expect(out.autoSwapped).toBeUndefined();
  expect(out.swapSkipped).toBe("swap failed");
  getBal.mockRestore();
  swapSpy.mockRestore();
});
