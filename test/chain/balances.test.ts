import { expect, test, vi } from "vitest";
import { getWalletBalances } from "../../src/chain/balances.js";
import { makeTestContext } from "../helpers/chain.js";
import { SOL_MINT } from "../../src/chain/context.js";

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response;
}

test("Helius path: splits native SOL from tokens", async () => {
  const helius = jsonResponse({
    balances: [
      { mint: SOL_MINT, symbol: "SOL", balance: 2.5, pricePerToken: 150, usdValue: 375 },
      { mint: "MintB", symbol: "BONK", balance: 1000, pricePerToken: 0.01, usdValue: 10 },
    ],
    totalUsdValue: 385,
  });
  const fetchImpl = vi.fn(async () => helius) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl, env: { ...makeTestContext().env, HELIUS_API_KEY: "key" } });
  const out = await getWalletBalances(ctx);
  expect(out.solBalance).toBeCloseTo(2.5);
  expect(out.tokens.find((t) => t.mint === "MintB")?.amount).toBe(1000);
  expect(out.tokens.find((t) => t.mint === "MintB")?.usd).toBe(10);
  expect(out.tokens.some((t) => t.mint === SOL_MINT)).toBe(false);
});

test("RPC fallback when no Helius key: reads getBalance + token accounts", async () => {
  const connection = {
    getBalance: vi.fn(async () => 3_000_000_000),
    getParsedTokenAccountsByOwner: vi.fn(async () => ({
      value: [
        {
          account: {
            data: { parsed: { info: { mint: "MintB", tokenAmount: { uiAmount: 42, decimals: 6 } } } },
          },
        },
      ],
    })),
  } as any;
  const ctx = makeTestContext({ connection });
  const out = await getWalletBalances(ctx);
  expect(out.solBalance).toBeCloseTo(3);
  expect(out.tokens[0]).toMatchObject({ mint: "MintB", amount: 42, decimals: 6 });
});
