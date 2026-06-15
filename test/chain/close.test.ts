import { expect, test, vi } from "vitest";
import BN from "bn.js";
import { closePosition } from "../../src/chain/close.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmPool } from "../../src/chain/types.js";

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
