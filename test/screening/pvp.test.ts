import { expect, test, vi } from "vitest";
import { detectPvpRisk, enrichPvpRisk } from "../../src/screening/pvp.js";
import { makeTestContext } from "../helpers/chain.js";

/** Build a ctx whose fetchImpl answers Jupiter /assets/search with `assets`. */
function ctxWithAssets(assets: unknown[]) {
  const fetchImpl = vi.fn(async (url: unknown) => {
    if (String(url).includes("/assets/search")) {
      return { ok: true, json: async () => assets } as unknown as Response;
    }
    return { ok: false, json: async () => [] } as unknown as Response;
  }) as unknown as typeof fetch;
  return makeTestContext({ fetchImpl });
}

const SOL = "So11111111111111111111111111111111111111112";

test("detectPvpRisk: real rival (same symbol, different mint, holders>=500) → HIGH", async () => {
  const ctx = ctxWithAssets([
    { id: "BONK_REAL", symbol: "BONK", name: "Bonk (real)", liquidity: 500_000, holderCount: 50_000, mcap: 1_000_000 },
    { id: "BONK_FAKE", symbol: "BONK", name: "Bonk copycat", liquidity: 80_000, holderCount: 800, mcap: 200_000 },
  ]);
  const out = await detectPvpRisk(ctx, "BONK", "BONK_REAL");
  expect(out.risk).toBe("high");
  expect(out.rival?.mint).toBe("BONK_FAKE");
  expect(out.rival?.holders).toBe(800);
});

test("detectPvpRisk: no rival (symbol unique) → NONE", async () => {
  const ctx = ctxWithAssets([
    { id: "UNIQ1", symbol: "UNIQ", name: "Unique", liquidity: 100_000, holderCount: 5_000 },
  ]);
  const out = await detectPvpRisk(ctx, "UNIQ", "UNIQ1");
  expect(out.risk).toBe("none");
  expect(out.rival).toBeNull();
});

test("detectPvpRisk: rival exists but holders below threshold → NONE", async () => {
  const ctx = ctxWithAssets([
    { id: "MAIN", symbol: "FOO", name: "Foo", liquidity: 50_000, holderCount: 10_000 },
    { id: "DUST", symbol: "FOO", name: "Foo dust", liquidity: 200, holderCount: 100 }, // below 500
  ]);
  const out = await detectPvpRisk(ctx, "FOO", "MAIN");
  expect(out.risk).toBe("none");
});

test("detectPvpRisk: case-insensitive symbol match (Bonk vs BONK)", async () => {
  const ctx = ctxWithAssets([
    { id: "MAIN", symbol: "bonk", name: "Bonk main", liquidity: 100_000, holderCount: 9_000 },
    { id: "RIVAL", symbol: "BONK", name: "Bonk rival", liquidity: 50_000, holderCount: 1_000 },
  ]);
  const out = await detectPvpRisk(ctx, "Bonk", "MAIN");
  expect(out.risk).toBe("high");
  expect(out.rival?.mint).toBe("RIVAL");
});

test("detectPvpRisk: getTokenInfo error → fail-safe NONE", async () => {
  const fetchImpl = vi.fn(async () => { throw new Error("network down"); }) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await detectPvpRisk(ctx, "ANY", "ANY1");
  expect(out.risk).toBe("none");
  expect(out.rival).toBeNull();
});

test("detectPvpRisk: empty symbol → NONE (no search)", async () => {
  const ctx = ctxWithAssets([]);
  const out = await detectPvpRisk(ctx, "", "ANY1");
  expect(out.risk).toBe("none");
});

test("enrichPvpRisk: only top-K by score get flagged; rest absent", async () => {
  const ctx = ctxWithAssets([
    { id: "A_MAIN", symbol: "TOKA", name: "A main", liquidity: 50_000, holderCount: 5_000 },
    { id: "A_RIVAL", symbol: "TOKA", name: "A rival", liquidity: 30_000, holderCount: 2_000 },
    { id: "B_MAIN", symbol: "TOKB", name: "B unique", liquidity: 80_000, holderCount: 8_000 },
  ]);
  const pools = [
    { poolAddress: "poolA", baseSymbol: "TOKA", baseMint: "A_MAIN", score: 90 },
    { poolAddress: "poolB", baseSymbol: "TOKB", baseMint: "B_MAIN", score: 80 },
    { poolAddress: "poolC", baseSymbol: "TOKC", baseMint: "C_MAIN", score: 70 },
    { poolAddress: "poolD", baseSymbol: "TOKD", baseMint: "D_MAIN", score: 60 },
  ];
  const out = await enrichPvpRisk(ctx, pools, 2); // topK=2
  expect(out.size).toBe(1); // only poolA flagged (TOKB/C have no rivals)
  expect(out.get("poolA")?.risk).toBe("high");
  expect(out.has("poolC")).toBe(false); // beyond top-K
  expect(out.has("poolD")).toBe(false);
});

test("enrichPvpRisk: pools sharing a symbol reuse one cached search", async () => {
  let searchCalls = 0;
  const fetchImpl = vi.fn(async (url: unknown) => {
    if (String(url).includes("/assets/search")) {
      searchCalls += 1;
      return {
        ok: true,
        json: async () => [
          { id: "X1", symbol: "SHARED", name: "X one", liquidity: 100_000, holderCount: 5_000 },
          { id: "X2", symbol: "SHARED", name: "X two", liquidity: 50_000, holderCount: 1_500 },
        ],
      } as unknown as Response;
    }
    return { ok: false, json: async () => [] } as unknown as Response;
  }) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const pools = [
    { poolAddress: "poolX1", baseSymbol: "SHARED", baseMint: "X1", score: 90 },
    { poolAddress: "poolX2", baseSymbol: "SHARED", baseMint: "X2", score: 80 },
  ];
  const out = await enrichPvpRisk(ctx, pools, 3);
  expect(searchCalls).toBe(1); // one search reused for both
  expect(out.get("poolX1")?.risk).toBe("high");
  expect(out.get("poolX1")?.rival?.mint).toBe("X2");
  expect(out.get("poolX2")?.risk).toBe("high");
  expect(out.get("poolX2")?.rival?.mint).toBe("X1");
});

test("enrichPvpRisk: empty input → empty map", async () => {
  const ctx = ctxWithAssets([]);
  const out = await enrichPvpRisk(ctx, [], 3);
  expect(out.size).toBe(0);
});
