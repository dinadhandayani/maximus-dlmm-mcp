import { expect, test, vi } from "vitest";
import { makeTestContext } from "../helpers/chain.js";

test("makeTestContext exposes an injectable sendTx", async () => {
  const sendTx = vi.fn(async () => "SIG_TEST");
  const ctx = makeTestContext({ sendTx });
  const sig = await ctx.sendTx({} as any, []);
  expect(sig).toBe("SIG_TEST");
  expect(sendTx).toHaveBeenCalledTimes(1);
});

test("default makeTestContext sendTx throws until stubbed", async () => {
  const ctx = makeTestContext();
  await expect(ctx.sendTx({} as any, [])).rejects.toThrow();
});
