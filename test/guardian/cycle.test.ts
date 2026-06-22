import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { insertPosition, getPosition } from "../../src/db/repos/positions.js";
import { seedDefaults } from "../../src/db/repos/config.js";
import { latestSnapshot } from "../../src/db/repos/snapshots.js";
import { recentDecisions } from "../../src/db/repos/decisions.js";
import { runGuardianCycle } from "../../src/guardian/cycle.js";
import { createMutex } from "../../src/guardian/mutex.js";
import { makeTestContext } from "../helpers/chain.js";
import type { GuardianDeps } from "../../src/guardian/deps.js";
import type { OnChainPosition } from "../../src/chain/types.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
  seedDefaults(db);
  insertPosition(db, { id: "pos1", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "spot", bin_lower: 90, bin_upper: 110, deploy_amount_sol: 1, deploy_params: { strategy: "spot", binsBelow: 10, binsAbove: 10, amountSol: 1 }, deployed_at: 0 });
});

function oc(over: Partial<OnChainPosition> = {}): OnChainPosition {
  return { position: "pos1", pool: "PoolA", baseMint: "MintX", lowerBin: 90, upperBin: 110, activeBin: 100, inRange: true, baseAmount: 0, quoteAmount: 1, unclaimedFeeBase: 0, unclaimedFeeQuote: 0, currentValueSol: 1, ...over };
}

function deps(over: Partial<GuardianDeps> = {}): GuardianDeps {
  return {
    getOnChainPositions: vi.fn(async () => [oc()]),
    getActiveBin: vi.fn(async () => ({ binId: 100, price: 1 })),
    getPoolFeePerTvl24h: vi.fn(async () => 0.1),
    closePosition: vi.fn(async () => ({ success: true, txs: ["SIG"] })),
    getWalletBalances: vi.fn(async () => ({ wallet: "w", solBalance: 0, tokens: [] })),
    ...over,
  } as GuardianDeps;
}

test("healthy position: snapshot recorded, stays open", async () => {
  const ctx = makeTestContext({ dryRun: false });
  await runGuardianCycle(ctx, db, createMutex(), deps(), 60_000);
  expect(getPosition(db, "pos1")?.status).toBe("open");
  expect(latestSnapshot(db, "pos1")?.in_range).toBe(1);
});

test("stop-loss: heavy loss triggers CLOSE", async () => {
  const ctx = makeTestContext({ dryRun: false });
  const d = deps({ getOnChainPositions: vi.fn(async () => [oc({ currentValueSol: 0.5 })]) });
  await runGuardianCycle(ctx, db, createMutex(), d, 60_000);
  expect(getPosition(db, "pos1")?.status).toBe("closed");
  expect(d.closePosition).toHaveBeenCalledTimes(1);
});

test("on-chain position with no matching DB row is ignored", async () => {
  const ctx = makeTestContext({ dryRun: false });
  const d = deps({ getOnChainPositions: vi.fn(async () => [oc({ position: "ghost", currentValueSol: 0.1 })]) });
  await runGuardianCycle(ctx, db, createMutex(), d, 60_000);
  expect(getPosition(db, "pos1")?.status).toBe("open");
  expect(d.closePosition).not.toHaveBeenCalled();
});

test("missing fee metric does not trigger LOW_YIELD (fail-safe)", async () => {
  const ctx = makeTestContext({ dryRun: false });
  const d = deps({ getPoolFeePerTvl24h: vi.fn(async () => null) });
  await runGuardianCycle(ctx, db, createMutex(), d, 7_200_000);
  expect(getPosition(db, "pos1")?.status).toBe("open");
});

test("getActiveBin failure does NOT close a base-heavy in-range position (no false stop-loss)", async () => {
  const ctx = makeTestContext({ dryRun: false });
  // base-heavy position; if base were valued at 0 this reads ~-100% and would stop-loss.
  const d = deps({
    getActiveBin: vi.fn(async () => { throw new Error("rpc down"); }),
    getOnChainPositions: vi.fn(async (_ctx: unknown, opts: { priceResolver?: (p: string, b: number) => Promise<number> }) => {
      const price = opts.priceResolver ? await opts.priceResolver("PoolA", 100) : 0;
      return [oc({ baseAmount: 100, quoteAmount: 0, currentValueSol: 0 + 100 * price, inRange: true })];
    }) as any,
  });
  await runGuardianCycle(ctx, db, createMutex(), d, 60_000);
  expect(getPosition(db, "pos1")?.status).toBe("open"); // NOT closed
  expect(d.closePosition).not.toHaveBeenCalled();
});

test("dry-run cycle: stop-loss decision logged but position not closed", async () => {
  const ctx = makeTestContext({ dryRun: true });
  const d = deps({ getOnChainPositions: vi.fn(async () => [oc({ currentValueSol: 0.5 })]), closePosition: vi.fn(async () => ({ success: true, dryRun: true })) });
  await runGuardianCycle(ctx, db, createMutex(), d, 60_000);
  expect(getPosition(db, "pos1")?.status).toBe("open"); // dry-run: not mutated
});

test("fresh deploy with unsettled value (≈0) is NOT stop-lossed (settle grace)", async () => {
  const ctx = makeTestContext({ dryRun: false });
  // pos1 deployed_at 0; now = 60_000 (1 min) < settleGraceMinutes (3). On-chain
  // value reads ~0 because the deploy has not settled — naive pnl is -100%.
  const d = deps({ getOnChainPositions: vi.fn(async () => [oc({ currentValueSol: 0, quoteAmount: 0 })]) });
  await runGuardianCycle(ctx, db, createMutex(), d, 60_000);
  expect(getPosition(db, "pos1")?.status).toBe("open"); // NOT closed
  expect(d.closePosition).not.toHaveBeenCalled();
});

test("after settle grace, a genuinely worthless position IS stop-lossed", async () => {
  const ctx = makeTestContext({ dryRun: false });
  // now = 600_000 (10 min) > settleGraceMinutes: value≈0 is a real total loss now.
  const d = deps({ getOnChainPositions: vi.fn(async () => [oc({ currentValueSol: 0, quoteAmount: 0 })]) });
  await runGuardianCycle(ctx, db, createMutex(), d, 600_000);
  expect(getPosition(db, "pos1")?.status).toBe("closed");
  expect(d.closePosition).toHaveBeenCalledTimes(1);
});

test("threads Meteora realized history into a real position's PnL", async () => {
  const ctx = makeTestContext({ dryRun: false });
  const getDepositHistory = vi.fn(async () => ({ pos1: { depositsSol: 1, withdrawalsSol: 0, claimedFeesSol: 0.5 } }));
  const d = deps({
    getOnChainPositions: vi.fn(async () => [oc({ currentValueSol: 1, quoteAmount: 1, baseAmount: 0, unclaimedFeeQuote: 0 })]),
    getDepositHistory,
  });
  await runGuardianCycle(ctx, db, createMutex(), d, 60_000);
  expect(getDepositHistory).toHaveBeenCalledTimes(1);
  // pnl = (1 + 0 + 0 + 0.5 - 1)/1*100 = 50
  expect(latestSnapshot(db, "pos1")?.pnl_pct).toBeCloseTo(50, 6);
});

test("excludes paper- positions from the deposit fetch (self path)", async () => {
  const ctx = makeTestContext({ dryRun: false });
  db.prepare("DELETE FROM positions WHERE id = 'pos1'").run();
  insertPosition(db, { id: "paper-abc", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "spot", bin_lower: 90, bin_upper: 110, deploy_amount_sol: 1, deploy_params: { strategy: "spot" }, deployed_at: 0 });
  const getDepositHistory = vi.fn(async () => ({}));
  const d = deps({
    getOnChainPositions: vi.fn(async () => [oc({ position: "paper-abc", currentValueSol: 1.2, quoteAmount: 1.2, baseAmount: 0, unclaimedFeeQuote: 0 })]),
    getDepositHistory,
  });
  await runGuardianCycle(ctx, db, createMutex(), d, 60_000);
  expect(getDepositHistory).not.toHaveBeenCalled();
  // self path: (1.2 + 0 + 0 - 1)/1*100 = 20
  expect(latestSnapshot(db, "paper-abc")?.pnl_pct).toBeCloseTo(20, 6);
});

test("OOR-but-STAY does NOT spam the decisions table (regression: was ~120 DIAGNOSTIC rows/wait)", async () => {
  // A position pumped past its upper bin (OOR above) but hasn't reached the
  // oorAllQuoteWaitMinutes threshold stays STAY. Previously each guardian tick
  // wrote a `DIAGNOSTIC` decision row — over a 180min wait that buried real
  // decisions in get_recent_decisions. The OOR streak is already in snapshots;
  // the decision table must stay clean.
  const ctx = makeTestContext({ dryRun: false });
  const d = deps({
    // activeBin 150 > upperBin 110 → OOR above; value still ~1 so no STOP_LOSS.
    getOnChainPositions: vi.fn(async () => [oc({ activeBin: 150, inRange: false, currentValueSol: 1, quoteAmount: 1, baseAmount: 0 })]),
    getActiveBin: vi.fn(async () => ({ binId: 150, price: 1 })),
  });
  // Run 3 consecutive ticks — previously this wrote 3 DIAGNOSTIC rows.
  await runGuardianCycle(ctx, db, createMutex(), d, 60_000);
  await runGuardianCycle(ctx, db, createMutex(), d, 120_000);
  await runGuardianCycle(ctx, db, createMutex(), d, 180_000);
  const diagnostics = recentDecisions(db, 50).filter((r) => r.action === "DIAGNOSTIC");
  expect(diagnostics).toEqual([]);
  expect(getPosition(db, "pos1")?.status).toBe("open"); // still waiting, not closed
});
