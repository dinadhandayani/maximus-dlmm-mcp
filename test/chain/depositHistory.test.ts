import { describe, it, expect } from "vitest";
import { fetchDlmmPnlForPool } from "../../src/chain/depositHistory.js";
import type { ChainContext } from "../../src/chain/context.js";

function ctxWith(fetchImpl: typeof fetch): ChainContext {
  return { fetchImpl } as unknown as ChainContext;
}

const POOL = "PoolAddr111";
const WALLET = "Wallet111";

describe("fetchDlmmPnlForPool", () => {
  it("parses allTime totals keyed by position address", async () => {
    const body = {
      positions: [
        {
          positionAddress: "Pos1",
          allTimeDeposits: { total: { sol: 2.5 } },
          allTimeWithdrawals: { total: { sol: 0.4 } },
          allTimeFees: { total: { sol: 0.1 } },
        },
      ],
    };
    const ctx = ctxWith((async () =>
      new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch);
    const out = await fetchDlmmPnlForPool(ctx, POOL, WALLET);
    expect(out.Pos1).toEqual({ depositsSol: 2.5, withdrawalsSol: 0.4, claimedFeesSol: 0.1 });
  });

  it("returns {} on non-OK response", async () => {
    const ctx = ctxWith((async () =>
      new Response("nope", { status: 500 })) as unknown as typeof fetch);
    expect(await fetchDlmmPnlForPool(ctx, POOL, WALLET)).toEqual({});
  });

  it("returns {} when fetch throws", async () => {
    const ctx = ctxWith((async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch);
    expect(await fetchDlmmPnlForPool(ctx, POOL, WALLET)).toEqual({});
  });

  it("defaults missing totals to 0 and falls back through address keys", async () => {
    const body = { data: [{ position: "Pos2", allTimeDeposits: { total: { sol: 1 } } }] };
    const ctx = ctxWith((async () =>
      new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch);
    const out = await fetchDlmmPnlForPool(ctx, POOL, WALLET);
    expect(out.Pos2).toEqual({ depositsSol: 1, withdrawalsSol: 0, claimedFeesSol: 0 });
  });
});
