import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { seedDefaults } from "../../src/db/repos/config.js";
import { insertPosition, getPosition, listOpenPositions } from "../../src/db/repos/positions.js";
import { recentSnapshots } from "../../src/db/repos/snapshots.js";
import { recentDecisions } from "../../src/db/repos/decisions.js";
import { betaFor, simulatePaperPositions, makePaperDeps, paperId } from "../../src/guardian/paper.js";
import { runGuardianCycle } from "../../src/guardian/cycle.js";
import { createMutex } from "../../src/guardian/mutex.js";
import type { GuardianDeps } from "../../src/guardian/deps.js";
import { makeTestContext } from "../helpers/chain.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
  seedDefaults(db);
});

test("betaFor maps deploy shape to base exposure", () => {
  expect(betaFor({ side: "token" })).toBe(1);
  expect(betaFor({ managed: "bid_ask_flip", leg: "sol" })).toBe(0);
  expect(betaFor({ managed: "bid_ask_flip", leg: "token" })).toBe(1);
  expect(betaFor({ binsBelow: 10, binsAbove: 10 })).toBe(0.5);
  expect(betaFor({ binsBelow: 20, binsAbove: 0 })).toBe(0); // bid: all quote
  expect(betaFor({ binsBelow: 0, binsAbove: 20 })).toBe(1); // ask: all base
  expect(betaFor({})).toBe(0.5);
});

function seedPosition(over: Partial<Parameters<typeof insertPosition>[1]> = {}) {
  insertPosition(db, {
    id: paperId("POOL", 1000), pool: "POOL", base_mint: "MintX", quote_mint: "So111",
    strategy: "spot", bin_lower: 0, bin_upper: 200, deploy_amount_sol: 2,
    deploy_params: { strategy: "spot", binsBelow: 10, binsAbove: 10, amountSol: 2, deployPriceSol: 100 },
    deployed_at: 0,
    ...over,
  });
}

test("simulatePaperPositions tracks value vs entry price (beta 0.5)", async () => {
  seedPosition();
  const ctx = makeTestContext({ paper: true });
  const getBin = async () => ({ binId: 100, price: 110 }); // +10%
  const getFee = async () => 0.05;
  const now = 1440 * 60_000; // 24h after deployed_at=0 → minutesOpen=1440
  const [oc] = await simulatePaperPositions(ctx, db, now, getBin, getFee);
  // value = 2 * (1 + 0.5*0.10) = 2.1
  expect(oc.currentValueSol).toBeCloseTo(2.1, 5);
  expect(oc.inRange).toBe(true);
  // fee = 2 * 0.05 * (1440/1440) = 0.1
  expect(oc.unclaimedFeeQuote).toBeCloseTo(0.1, 5);
});

test("simulatePaperPositions: out-of-range accrues no fees", async () => {
  seedPosition();
  const ctx = makeTestContext({ paper: true });
  const getBin = async () => ({ binId: 500, price: 110 }); // above upper bin 200
  const [oc] = await simulatePaperPositions(ctx, db, 1440 * 60_000, getBin, async () => 0.05);
  expect(oc.inRange).toBe(false);
  expect(oc.unclaimedFeeQuote).toBe(0);
});

test("guardian cycle runs on a paper position: records snapshot, fires stop-loss, closes in DB", async () => {
  // beta 1 (all base), price halves → ~-50% pnl → stop-loss
  seedPosition({
    deploy_amount_sol: 1,
    deploy_params: { strategy: "spot", binsBelow: 0, binsAbove: 10, amountSol: 1, deployPriceSol: 100 },
  });
  const id = listOpenPositions(db)[0].id;
  const ctx = makeTestContext({ paper: true, dryRun: true });

  const real: GuardianDeps = {
    getOnChainPositions: async () => [],
    getActiveBin: async () => ({ binId: 100, price: 50 }), // -50% and in range [0,200]
    getPoolFeePerTvl24h: async () => 0,
    closePosition: async () => ({ success: true }),
    deployPosition: async () => ({ success: true, position: "new", lowerBinId: 0, upperBinId: 0 }),
    getWalletBalances: async () => ({ wallet: "W", solBalance: 0, tokens: [] }),
  };
  const deps = makePaperDeps(real, db);

  await runGuardianCycle(ctx, db, createMutex(), deps, 1000);

  expect(recentSnapshots(db, id, 10).length).toBe(1);
  const decisions = recentDecisions(db, 10);
  expect(decisions.some((d) => d.action === "STOP_LOSS")).toBe(true);
  expect(getPosition(db, id)?.status).toBe("closed");
});
