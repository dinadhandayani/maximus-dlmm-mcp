import { describe, expect, it, test, vi } from "vitest";
import { realGuardianDeps } from "../../src/guardian/deps.js";
import type { ChainContext } from "../../src/chain/context.js";

test("realGuardianDeps wires the real chain + screening fns", () => {
  const d = realGuardianDeps();
  expect(typeof d.getOnChainPositions).toBe("function");
  expect(typeof d.getActiveBin).toBe("function");
  expect(typeof d.getPoolFeePerTvl24h).toBe("function");
  expect(typeof d.closePosition).toBe("function");
  expect(typeof d.getWalletBalances).toBe("function");
  expect(typeof d.getPoolMetrics).toBe("function");
  // The guardian is exit-only — it must NOT carry deployPosition.
  expect((d as { deployPosition?: unknown }).deployPosition).toBeUndefined();
});

// Real base58 Solana addresses (required — "Pos1"/"PosX" are not valid base58 and throw in new PublicKey())
const POS1 = "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC";
const POSX = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

function makeCtx(fetchBody: unknown, sig: string) {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify(fetchBody), { status: 200 }));
  const getSignaturesForAddress = vi.fn(async () => [{ signature: sig }]);
  const ctx = { fetchImpl, connection: { getSignaturesForAddress } } as unknown as ChainContext;
  return { ctx, fetchImpl, getSignaturesForAddress };
}

const body = { positions: [{ positionAddress: POS1, allTimeDeposits: { total: { sol: 2 } } }] };

describe("getDepositHistory cache", () => {
  it("returns parsed entries keyed by position, null for unknown", async () => {
    const deps = realGuardianDeps();
    const { ctx } = makeCtx(body, "sigA");
    const out = await deps.getDepositHistory!(ctx, {
      pool: "pool1", positionAddrs: [POS1, POSX], wallet: "W", ttlMs: 300000, now: 0,
    });
    expect(out[POS1]?.depositsSol).toBe(2);
    expect(out[POSX]).toBeNull();
  });

  it("serves from cache when fresh and signatures match (no refetch)", async () => {
    const deps = realGuardianDeps();
    const { ctx, fetchImpl } = makeCtx(body, "sigA");
    await deps.getDepositHistory!(ctx, { pool: "pool1", positionAddrs: [POS1], wallet: "W", ttlMs: 300000, now: 0 });
    await deps.getDepositHistory!(ctx, { pool: "pool1", positionAddrs: [POS1], wallet: "W", ttlMs: 300000, now: 1000 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refetches when the TTL lapses", async () => {
    const deps = realGuardianDeps();
    const { ctx, fetchImpl } = makeCtx(body, "sigA");
    await deps.getDepositHistory!(ctx, { pool: "pool1", positionAddrs: [POS1], wallet: "W", ttlMs: 300000, now: 0 });
    await deps.getDepositHistory!(ctx, { pool: "pool1", positionAddrs: [POS1], wallet: "W", ttlMs: 300000, now: 400000 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("refetches when a position signature changes", async () => {
    const deps = realGuardianDeps();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
    let sig = "sigA";
    const getSignaturesForAddress = vi.fn(async () => [{ signature: sig }]);
    const ctx = { fetchImpl, connection: { getSignaturesForAddress } } as unknown as ChainContext;
    await deps.getDepositHistory!(ctx, { pool: "pool1", positionAddrs: [POS1], wallet: "W", ttlMs: 300000, now: 0 });
    sig = "sigB";
    await deps.getDepositHistory!(ctx, { pool: "pool1", positionAddrs: [POS1], wallet: "W", ttlMs: 300000, now: 100 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
