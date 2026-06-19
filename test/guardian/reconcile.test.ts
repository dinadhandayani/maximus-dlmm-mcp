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

function addOpen(id: string, pool = "PoolA") {
  insertPosition(db, {
    id, pool, base_mint: "MintX", quote_mint: "So111", strategy: "spot",
    bin_lower: 0, bin_upper: 1, deploy_amount_sol: 0.3, deploy_params: {}, deployed_at: 0,
  });
}

test("orphan (on-chain account gone) → closed + RECONCILE_CLOSE decision", async () => {
  const ctx = makeTestContext({ dryRun: false });
  addOpen("pos1");
  const out = await reconcileOrphanedPositions(ctx, db, 1000, { getAccountInfo: vi.fn(async () => null) });
  expect(out.closed).toEqual(["pos1"]);
  expect(getPosition(db, "pos1")?.status).toBe("closed");
  expect(recentDecisions(db, 1)[0].action).toBe("RECONCILE_CLOSE");
});

test("live position (account exists) → left open", async () => {
  const ctx = makeTestContext({ dryRun: false });
  addOpen("pos1");
  const out = await reconcileOrphanedPositions(ctx, db, 1000, { getAccountInfo: vi.fn(async () => ({ lamports: 1 })) });
  expect(out.closed).toEqual([]);
  expect(getPosition(db, "pos1")?.status).toBe("open");
});

test("getAccountInfo error → fail-safe, position left open", async () => {
  const ctx = makeTestContext({ dryRun: false });
  addOpen("pos1");
  const out = await reconcileOrphanedPositions(ctx, db, 1000, { getAccountInfo: vi.fn(async () => { throw new Error("rpc down"); }) });
  expect(out.closed).toEqual([]);
  expect(getPosition(db, "pos1")?.status).toBe("open");
});

test("paper position is skipped (synthetic id)", async () => {
  const ctx = makeTestContext({ dryRun: false });
  addOpen("paper-PoolA-1");
  const spy = vi.fn(async () => null);
  const out = await reconcileOrphanedPositions(ctx, db, 1000, { getAccountInfo: spy });
  expect(spy).not.toHaveBeenCalled();
  expect(out.checked).toBe(0);
  expect(getPosition(db, "paper-PoolA-1")?.status).toBe("open");
});

test("dry-run / paper mode → no-op", async () => {
  addOpen("pos1");
  const dry = makeTestContext({ dryRun: true });
  expect((await reconcileOrphanedPositions(dry, db, 1000, { getAccountInfo: vi.fn(async () => null) })).closed).toEqual([]);
  expect(getPosition(db, "pos1")?.status).toBe("open");
  const paper = makeTestContext({ dryRun: true, paper: true });
  expect((await reconcileOrphanedPositions(paper, db, 1000, { getAccountInfo: vi.fn(async () => null) })).closed).toEqual([]);
  expect(getPosition(db, "pos1")?.status).toBe("open");
});
