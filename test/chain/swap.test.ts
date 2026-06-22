import { expect, test, vi } from "vitest";
import { swapToken } from "../../src/chain/swap.js";
import { makeTestContext } from "../helpers/chain.js";
import { SOL_MINT } from "../../src/chain/context.js";

test("dry run returns a simulated result without calling fetch", async () => {
  const fetchImpl = vi.fn();
  const ctx = makeTestContext({ dryRun: true, fetchImpl: fetchImpl as unknown as typeof fetch });
  const out = await swapToken(ctx, { inputMint: "MintB", outputMint: SOL_MINT, amount: 5 });
  expect(out.dryRun).toBe(true);
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("live swap: requests order, signs, executes, returns signature", async () => {
  const { VersionedTransaction, TransactionMessage, PublicKey, SystemProgram } = await import("@solana/web3.js");

  const connection = { getParsedAccountInfo: vi.fn(async () => ({ value: { data: { parsed: { info: { decimals: 6 } } } } })) } as any;

  const fetchImpl = vi.fn();
  const ctx = makeTestContext({ dryRun: false, fetchImpl: fetchImpl as unknown as typeof fetch, connection });

  // Build a serializable v0 tx whose ONLY signer is ctx.wallet, so tx.sign([ctx.wallet]) succeeds.
  const msg = new TransactionMessage({
    payerKey: ctx.wallet.publicKey,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [
      SystemProgram.transfer({ fromPubkey: ctx.wallet.publicKey, toPubkey: new PublicKey(SOL_MINT), lamports: 1 }),
    ],
  }).compileToV0Message();
  const orderTxB64 = Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");

  fetchImpl.mockImplementation(async (url: string) => {
    if (String(url).includes("/order")) {
      return { ok: true, json: async () => ({ transaction: orderTxB64, requestId: "req1", feeBps: 50, feeMint: SOL_MINT }) } as any;
    }
    return { ok: true, json: async () => ({ status: "Success", code: 0, signature: "SIG123", inputAmountResult: 5, outputAmountResult: 9 }) } as any;
  });

  const out = await swapToken(ctx, { inputMint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", outputMint: SOL_MINT, amount: 5 });
  expect(out.success).toBe(true);
  expect(out.tx).toBe("SIG123");
  expect(out.amountOut).toBe(9);
  const orderCall = fetchImpl.mock.calls.find((c) => String(c[0]).includes("/order"))!;
  expect(String(orderCall[0])).toContain("amount=5000000");
});

test("live swap: status 'Success' + code 0 (real Jupiter shape) is reported as success", async () => {
  // Regression for BUG-1: a prior check demanded status === "Succeeded", which
  // the real /execute API never returns (it sends status:"Success", code:0).
  // daemon.log showed every live swap misreported as failed despite an on-chain
  // signature. This test mirrors the real response shape exactly.
  const { VersionedTransaction, TransactionMessage, PublicKey, SystemProgram } = await import("@solana/web3.js");
  const connection = { getParsedAccountInfo: vi.fn(async () => ({ value: { data: { parsed: { info: { decimals: 6 } } } } })) } as any;
  const fetchImpl = vi.fn();
  const ctx = makeTestContext({ dryRun: false, fetchImpl: fetchImpl as unknown as typeof fetch, connection });
  const msg = new TransactionMessage({
    payerKey: ctx.wallet.publicKey,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [SystemProgram.transfer({ fromPubkey: ctx.wallet.publicKey, toPubkey: new PublicKey(SOL_MINT), lamports: 1 })],
  }).compileToV0Message();
  const orderTxB64 = Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
  fetchImpl.mockImplementation(async (url: string) => {
    if (String(url).includes("/order")) {
      return { ok: true, json: async () => ({ transaction: orderTxB64, requestId: "req1" }) } as any;
    }
    return { ok: true, json: async () => ({ status: "Success", code: 0, signature: "3NpQ1qb", outputAmountResult: 9 }) } as any;
  });
  const out = await swapToken(ctx, { inputMint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", outputMint: SOL_MINT, amount: 5 });
  expect(out.success).toBe(true);
  expect(out.tx).toBe("3NpQ1qb");
});

test("negative execute code = failure (no false-positive on error)", async () => {
  const { VersionedTransaction, TransactionMessage, PublicKey, SystemProgram } = await import("@solana/web3.js");
  const connection = { getParsedAccountInfo: vi.fn(async () => ({ value: { data: { parsed: { info: { decimals: 6 } } } } })) } as any;
  const fetchImpl = vi.fn();
  const ctx = makeTestContext({ dryRun: false, fetchImpl: fetchImpl as unknown as typeof fetch, connection });
  const msg = new TransactionMessage({
    payerKey: ctx.wallet.publicKey,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [SystemProgram.transfer({ fromPubkey: ctx.wallet.publicKey, toPubkey: new PublicKey(SOL_MINT), lamports: 1 })],
  }).compileToV0Message();
  const orderTxB64 = Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
  fetchImpl.mockImplementation(async (url: string) => {
    if (String(url).includes("/order")) {
      return { ok: true, json: async () => ({ transaction: orderTxB64, requestId: "req1" }) } as any;
    }
    return { ok: true, json: async () => ({ status: "Failed", code: -1, error: "slippage" }) } as any;
  });
  const out = await swapToken(ctx, { inputMint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", outputMint: SOL_MINT, amount: 5 });
  expect(out.success).toBe(false);
});

test("malformed order transaction returns {success:false}, does not throw", async () => {
  const connection = { getParsedAccountInfo: vi.fn(async () => ({ value: { data: { parsed: { info: { decimals: 6 } } } } })) } as any;
  const fetchImpl = vi.fn(async (url: string) => {
    if (String(url).includes("/order")) {
      // ok response but transaction is not valid base64-serialized tx
      return { ok: true, json: async () => ({ transaction: "!!!not-base64!!!", requestId: "req1" }) } as any;
    }
    return { ok: true, json: async () => ({ status: "Success", code: 0, signature: "X" }) } as any;
  });
  const ctx = makeTestContext({ dryRun: false, fetchImpl: fetchImpl as unknown as typeof fetch, connection });
  const out = await swapToken(ctx, { inputMint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", outputMint: SOL_MINT, amount: 5 });
  expect(out.success).toBe(false);
  expect(out.error).toBeTruthy();
});

test("execute response that rejects json returns {success:false}, does not throw", async () => {
  const { VersionedTransaction, TransactionMessage, PublicKey, SystemProgram } = await import("@solana/web3.js");
  const connection = { getParsedAccountInfo: vi.fn(async () => ({ value: { data: { parsed: { info: { decimals: 6 } } } } })) } as any;
  const fetchImpl = vi.fn();
  const ctx = makeTestContext({ dryRun: false, fetchImpl: fetchImpl as unknown as typeof fetch, connection });
  const msg = new TransactionMessage({
    payerKey: ctx.wallet.publicKey,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [SystemProgram.transfer({ fromPubkey: ctx.wallet.publicKey, toPubkey: new PublicKey(SOL_MINT), lamports: 1 })],
  }).compileToV0Message();
  const orderTxB64 = Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
  fetchImpl.mockImplementation(async (url: string) => {
    if (String(url).includes("/order")) {
      return { ok: true, json: async () => ({ transaction: orderTxB64, requestId: "req1" }) } as any;
    }
    return { ok: true, json: async () => { throw new Error("boom"); } } as any;
  });
  const out = await swapToken(ctx, { inputMint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", outputMint: SOL_MINT, amount: 5 });
  expect(out.success).toBe(false);
});
