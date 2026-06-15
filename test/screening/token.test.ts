import { expect, test, vi } from "vitest";
import { getTokenInfo, getTokenNarrative, JUP_DATAPI } from "../../src/screening/token.js";
import { makeTestContext } from "../helpers/chain.js";

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response;
}

test("getTokenInfo maps Jupiter asset fields incl. audit bot/top holder pct", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse([
    { id: "MintX", name: "Tok", symbol: "TOK", mcap: 500000, usdPrice: 0.01, liquidity: 12345, holderCount: 1000, organicScore: 80, organicScoreLabel: "high", launchpad: "pump.fun", audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 42.5, botHoldersPercentage: 12.3 } },
  ])) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await getTokenInfo(ctx, "MintX");
  expect(out).toHaveLength(1);
  expect(out[0]).toMatchObject({ mint: "MintX", symbol: "TOK", holders: 1000, organic_score: 80 });
  expect(out[0].audit?.bot_holders_pct).toBeCloseTo(12.3);
  expect(out[0].audit?.top_holders_pct).toBeCloseTo(42.5);
  expect(String((fetchImpl as any).mock.calls[0][0])).toContain(`${JUP_DATAPI}/assets/search?query=MintX`);
});

test("getTokenInfo returns [] on http error", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse([], false)) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  expect(await getTokenInfo(ctx, "MintX")).toEqual([]);
});

test("getTokenNarrative returns narrative", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ narrative: "a dog coin", status: "success" })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await getTokenNarrative(ctx, "MintX");
  expect(out.narrative).toBe("a dog coin");
});
