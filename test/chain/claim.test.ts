import { expect, test, vi } from "vitest";
import { claimFees } from "../../src/chain/claim.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmPool } from "../../src/chain/types.js";

const POOL = "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC";
const POS = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

function ctxWithPool(pool: Partial<DlmmPool>, over = {}) {
  const base = makeTestContext(over);
  return makeTestContext({
    ...over,
    sdk: { ...base.sdk, DLMM: { ...base.sdk.DLMM, create: async () => pool as DlmmPool } } as any,
  });
}

test("dry run does not send and reports simulated", async () => {
  const sendTx = vi.fn();
  const ctx = ctxWithPool({}, { dryRun: true, sendTx });
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL });
  expect(out.dryRun).toBe(true);
  expect(sendTx).not.toHaveBeenCalled();
});

test("sends each claim tx and reports claimed", async () => {
  const sendTx = vi.fn(async () => "SIG");
  const pool = {
    getPosition: vi.fn(async () => ({ publicKey: { toString: () => POS }, positionData: { lowerBinId: 0, upperBinId: 0, positionBinData: [] } })),
    claimSwapFee: vi.fn(async () => [{} as any, {} as any]),
  } as unknown as DlmmPool;
  const ctx = ctxWithPool(pool, { dryRun: false, sendTx });
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL });
  expect(out.success).toBe(true);
  expect(out.claimed).toBe(true);
  expect(sendTx).toHaveBeenCalledTimes(2);
  expect(out.txs).toEqual(["SIG", "SIG"]);
});

test("no fees → claimed false, no sends", async () => {
  const sendTx = vi.fn(async () => "SIG");
  const pool = {
    getPosition: vi.fn(async () => ({ publicKey: { toString: () => POS }, positionData: { lowerBinId: 0, upperBinId: 0, positionBinData: [] } })),
    claimSwapFee: vi.fn(async () => []),
  } as unknown as DlmmPool;
  const ctx = ctxWithPool(pool, { dryRun: false, sendTx });
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL });
  expect(out.claimed).toBe(false);
  expect(sendTx).not.toHaveBeenCalled();
});

test("SDK error returns {success:false}, does not throw", async () => {
  const pool = { getPosition: vi.fn(async () => { throw new Error("rpc down"); }) } as unknown as DlmmPool;
  const ctx = ctxWithPool(pool, { dryRun: false, sendTx: vi.fn() });
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL });
  expect(out.success).toBe(false);
  expect(out.error).toBeTruthy();
});
