import { expect, test, vi } from "vitest";
import BN from "bn.js";
import { closePosition } from "../../src/chain/close.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmPool } from "../../src/chain/types.js";
import * as balancesMod from "../../src/chain/balances.js";
import * as swapMod from "../../src/chain/swap.js";

const POOL = "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC";
const POS = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const BASE = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function ctxWith(pool: Partial<DlmmPool>, over = {}) {
  const base = makeTestContext(over);
  return makeTestContext({
    ...over,
    sdk: { ...base.sdk, DLMM: { ...base.sdk.DLMM, create: async () => pool as DlmmPool } } as any,
  });
}

function positionWithLiquidity(liq: string) {
  return {
    publicKey: { toString: () => POS },
    positionData: { lowerBinId: 90, upperBinId: 110, positionBinData: [{ positionLiquidity: liq }] },
  };
}

test("dry run does not send or swap", async () => {
  const sendTx = vi.fn();
  const ctx = ctxWith({}, { dryRun: true, sendTx });
  const out = await closePosition(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE });
  expect(out.dryRun).toBe(true);
  expect(sendTx).not.toHaveBeenCalled();
});

test("with liquidity: claims, removeLiquidity(bps=10000, claimAndClose), sends", async () => {
  const sendTx = vi.fn(async () => "SIG");
  const removeLiquidity = vi.fn(async () => ({}) as any);
  const pool = {
    getPosition: vi.fn(async () => positionWithLiquidity("100")),
    claimSwapFee: vi.fn(async () => []),
    removeLiquidity,
    closePosition: vi.fn(),
  } as unknown as DlmmPool;
  const ctx = ctxWith(pool, { dryRun: false, sendTx });
  const out = await closePosition(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, skipSwap: true });
  expect(out.success).toBe(true);
  expect(removeLiquidity).toHaveBeenCalledTimes(1);
  const params = (removeLiquidity.mock.calls as any[][])[0][0] as any;
  expect(params.bps.toString()).toBe(new BN(10000).toString());
  expect(params.shouldClaimAndClose).toBe(true);
  expect(params.fromBinId).toBe(90);
  expect(params.toBinId).toBe(110);
  expect(sendTx).toHaveBeenCalled();
});

test("no liquidity: calls closePosition (not removeLiquidity)", async () => {
  const sendTx = vi.fn(async () => "SIG");
  const closeP = vi.fn(async () => ({}) as any);
  const removeLiquidity = vi.fn();
  const pool = {
    getPosition: vi.fn(async () => positionWithLiquidity("0")),
    claimSwapFee: vi.fn(async () => []),
    removeLiquidity,
    closePosition: closeP,
  } as unknown as DlmmPool;
  const ctx = ctxWith(pool, { dryRun: false, sendTx });
  const out = await closePosition(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, skipSwap: true });
  expect(out.success).toBe(true);
  expect(closeP).toHaveBeenCalledTimes(1);
  expect(removeLiquidity).not.toHaveBeenCalled();
});

test("SDK error returns {success:false}, does not throw", async () => {
  const pool = { getPosition: vi.fn(async () => { throw new Error("boom"); }) } as unknown as DlmmPool;
  const ctx = ctxWith(pool, { dryRun: false, sendTx: vi.fn() });
  const out = await closePosition(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE });
  expect(out.success).toBe(false);
});

test("auto-swap swaps only the freed delta, not the full wallet balance", async () => {
  const sendTx = vi.fn(async () => "SIG");
  const pool = {
    getPosition: vi.fn(async () => positionWithLiquidity("100")),
    claimSwapFee: vi.fn(async () => []),
    removeLiquidity: vi.fn(async () => ({}) as any),
    closePosition: vi.fn(),
  } as unknown as DlmmPool;
  const ctx = ctxWith(pool, { dryRun: false, sendTx });

  const getBal = vi.spyOn(balancesMod, "getWalletBalances");
  getBal.mockResolvedValueOnce({ wallet: "w", solBalance: 0, tokens: [{ mint: BASE, amount: 50, decimals: 6, usd: null }] }); // before
  getBal.mockResolvedValueOnce({ wallet: "w", solBalance: 0, tokens: [{ mint: BASE, amount: 150, decimals: 6, usd: null }] }); // after
  const swapSpy = vi.spyOn(swapMod, "swapToken").mockResolvedValue({ success: true, amountOut: 7 } as any);

  const out = await closePosition(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE });
  expect(out.autoSwapped).toBe(true);
  expect(swapSpy).toHaveBeenCalledTimes(1);
  expect(swapSpy.mock.calls[0][1].amount).toBe(100); // freed delta, not 150
  getBal.mockRestore();
  swapSpy.mockRestore();
});

test("auto-swap polls for the freed delta to settle before swapping (indexer lag)", async () => {
  const sendTx = vi.fn(async () => "SIG");
  const pool = {
    getPosition: vi.fn(async () => positionWithLiquidity("100")),
    claimSwapFee: vi.fn(async () => []),
    removeLiquidity: vi.fn(async () => ({}) as any),
    closePosition: vi.fn(),
  } as unknown as DlmmPool;
  const ctx = ctxWith(pool, { dryRun: false, sendTx });

  const getBal = vi.spyOn(balancesMod, "getWalletBalances");
  getBal
    .mockResolvedValueOnce({ wallet: "w", solBalance: 0, tokens: [{ mint: BASE, amount: 50, decimals: 6, usd: null }] }) // before
    .mockResolvedValueOnce({ wallet: "w", solBalance: 0, tokens: [{ mint: BASE, amount: 50, decimals: 6, usd: null }] }) // after #1: indexer lag, nothing freed yet
    .mockResolvedValueOnce({ wallet: "w", solBalance: 0, tokens: [{ mint: BASE, amount: 150, decimals: 6, usd: null }] }); // after #2: settled
  const swapSpy = vi.spyOn(swapMod, "swapToken").mockResolvedValue({ success: true, amountOut: 7 } as any);
  const sleep = vi.fn(async () => {});

  const out = await closePosition(ctx, {
    positionAddress: POS,
    poolAddress: POOL,
    baseMint: BASE,
    settle: { delayMs: 0, sleep },
  });
  expect(out.autoSwapped).toBe(true);
  expect(swapSpy).toHaveBeenCalledTimes(1);
  expect(swapSpy.mock.calls[0][1].amount).toBe(100); // freed delta seen only after the poll settles
  expect(sleep).toHaveBeenCalled(); // waited out the indexer lag instead of giving up
  getBal.mockRestore();
  swapSpy.mockRestore();
});

test("auto-swap gives up after the settle attempts when nothing frees (no false swap)", async () => {
  const sendTx = vi.fn(async () => "SIG");
  const pool = {
    getPosition: vi.fn(async () => positionWithLiquidity("100")),
    claimSwapFee: vi.fn(async () => []),
    removeLiquidity: vi.fn(async () => ({}) as any),
    closePosition: vi.fn(),
  } as unknown as DlmmPool;
  const ctx = ctxWith(pool, { dryRun: false, sendTx });

  const getBal = vi.spyOn(balancesMod, "getWalletBalances").mockResolvedValue({
    wallet: "w",
    solBalance: 0,
    tokens: [{ mint: BASE, amount: 50, decimals: 6, usd: null }],
  }); // never moves
  const swapSpy = vi.spyOn(swapMod, "swapToken").mockResolvedValue({ success: true, amountOut: 7 } as any);
  const sleep = vi.fn(async () => {});

  const out = await closePosition(ctx, {
    positionAddress: POS,
    poolAddress: POOL,
    baseMint: BASE,
    settle: { attempts: 3, delayMs: 0, sleep },
  });
  expect(out.success).toBe(true);
  expect(out.autoSwapped).toBeUndefined();
  expect(swapSpy).not.toHaveBeenCalled();
  expect(sleep).toHaveBeenCalledTimes(2); // 3 reads, sleep between them only
  getBal.mockRestore();
  swapSpy.mockRestore();
});
