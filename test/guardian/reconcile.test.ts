import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { insertPosition, getPosition } from "../../src/db/repos/positions.js";
import { recentDecisions } from "../../src/db/repos/decisions.js";
import { reconcileOrphanedPositions } from "../../src/guardian/reconcile.js";
import { makeTestContext } from "../helpers/chain.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

/** Insert an open position. `deployedAtMs` lets tests control age (default: far
 *  in the past so it clears the reconcile grace window). */
function addOpen(id: string, opts: { pool?: string; deployedAt?: number } = {}) {
  const { pool = "PoolA", deployedAt = 0 } = opts;
  insertPosition(db, {
    id, pool, base_mint: "MintX", quote_mint: "So111", strategy: "spot",
    bin_lower: 0, bin_upper: 1, deploy_amount_sol: 0.3, deploy_params: {}, deployed_at: deployedAt,
  });
}

// `now` far enough past that a deployed_at=0 position clears the 10-min grace.
const NOW = 20 * 60_000;
const noSleep = vi.fn(async () => {});

test("orphan (two consistent nulls, past grace) → closed + RECONCILE_CLOSE decision", async () => {
  const ctx = makeTestContext({ dryRun: false });
  addOpen("pos1");
  const out = await reconcileOrphanedPositions(ctx, db, NOW, {
    getAccountInfo: vi.fn(async () => null),
    sleep: noSleep,
  });
  expect(out.closed).toEqual(["pos1"]);
  expect(getPosition(db, "pos1")?.status).toBe("closed");
  expect(recentDecisions(db, 1)[0].action).toBe("RECONCILE_CLOSE");
});

test("live position (account exists) → left open", async () => {
  const ctx = makeTestContext({ dryRun: false });
  addOpen("pos1");
  const out = await reconcileOrphanedPositions(ctx, db, NOW, {
    getAccountInfo: vi.fn(async () => ({ lamports: 1 })),
    sleep: noSleep,
  });
  expect(out.closed).toEqual([]);
  expect(getPosition(db, "pos1")?.status).toBe("open");
});

test("getAccountInfo error → fail-safe, position left open", async () => {
  const ctx = makeTestContext({ dryRun: false });
  addOpen("pos1");
  const out = await reconcileOrphanedPositions(ctx, db, NOW, {
    getAccountInfo: vi.fn(async () => { throw new Error("rpc down"); }),
    sleep: noSleep,
  });
  expect(out.closed).toEqual([]);
  expect(getPosition(db, "pos1")?.status).toBe("open");
});

test("paper position is skipped (synthetic id)", async () => {
  const ctx = makeTestContext({ dryRun: false });
  addOpen("paper-PoolA-1");
  const spy = vi.fn(async () => null);
  const out = await reconcileOrphanedPositions(ctx, db, NOW, { getAccountInfo: spy, sleep: noSleep });
  expect(spy).not.toHaveBeenCalled();
  expect(out.checked).toBe(0);
  expect(getPosition(db, "paper-PoolA-1")?.status).toBe("open");
});

test("dry-run / paper mode → no-op", async () => {
  addOpen("pos1");
  const dry = makeTestContext({ dryRun: true });
  expect((await reconcileOrphanedPositions(dry, db, NOW, { getAccountInfo: vi.fn(async () => null), sleep: noSleep })).closed).toEqual([]);
  expect(getPosition(db, "pos1")?.status).toBe("open");
  const paper = makeTestContext({ dryRun: true, paper: true });
  expect((await reconcileOrphanedPositions(paper, db, NOW, { getAccountInfo: vi.fn(async () => null), sleep: noSleep })).closed).toEqual([]);
  expect(getPosition(db, "pos1")?.status).toBe("open");
});

// ── RPC-lag guards (the bug this fix targets) ──

test("fresh position (< grace window) is skipped even if account reads null", async () => {
  // Regression: a position deployed 5s ago, then a restart, then a lagging RPC
  // node reports null. Previously this false-closed the position, orphaning the
  // locked SOL with no guardian watching. Now the grace window skips it.
  const ctx = makeTestContext({ dryRun: false });
  addOpen("fresh", { deployedAt: NOW - 5_000 }); // 5s old, inside the 10-min grace
  const spy = vi.fn(async () => null);
  const out = await reconcileOrphanedPositions(ctx, db, NOW, { getAccountInfo: spy, sleep: noSleep });
  expect(spy).not.toHaveBeenCalled(); // never even queried — skipped by age
  expect(out.closed).toEqual([]);
  expect(out.skippedFresh).toEqual(["fresh"]);
  expect(getPosition(db, "fresh")?.status).toBe("open");
});

test("transient null (first null, re-poll finds account) → NOT closed", async () => {
  const ctx = makeTestContext({ dryRun: false });
  addOpen("laggy");
  // First read: null (node lagging). Re-poll: account exists (node caught up).
  let calls = 0;
  const getAccountInfo = vi.fn(async () => {
    calls += 1;
    return calls === 1 ? null : { lamports: 1 };
  });
  const out = await reconcileOrphanedPositions(ctx, db, NOW, { getAccountInfo, sleep: noSleep });
  expect(getAccountInfo).toHaveBeenCalledTimes(2);
  expect(out.closed).toEqual([]);
  expect(out.unconfirmed).toEqual(["laggy"]);
  expect(getPosition(db, "laggy")?.status).toBe("open");
});

test("re-poll RPC error (inconsistent) → fail-safe, NOT closed", async () => {
  const ctx = makeTestContext({ dryRun: false });
  addOpen("flaky");
  let calls = 0;
  const getAccountInfo = vi.fn(async () => {
    calls += 1;
    if (calls === 1) return null;
    throw new Error("rpc dropped");
  });
  const out = await reconcileOrphanedPositions(ctx, db, NOW, { getAccountInfo, sleep: noSleep });
  expect(out.closed).toEqual([]);
  expect(out.unconfirmed).toEqual(["flaky"]);
  expect(getPosition(db, "flaky")?.status).toBe("open");
});
