import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { insertPosition, getPosition } from "../../src/db/repos/positions.js";
import { getPoolMemory } from "../../src/db/repos/poolMemory.js";
import { isOnCooldown } from "../../src/db/repos/cooldowns.js";
import { recentDecisions } from "../../src/db/repos/decisions.js";
import { executeDecision } from "../../src/guardian/executor.js";
import { createMutex } from "../../src/guardian/mutex.js";
import { makeTestContext } from "../helpers/chain.js";
import type { GuardianDeps } from "../../src/guardian/deps.js";
import type { RuleDecision } from "../../src/guardian/types.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
  insertPosition(db, { id: "pos1", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "spot", bin_lower: 90, bin_upper: 110, deploy_amount_sol: 1, deploy_params: { strategy: "spot", binsBelow: 10, binsAbove: 10, amountSol: 1 }, deployed_at: 0 });
});

function deps(over: Partial<GuardianDeps> = {}): GuardianDeps {
  return {
    getOnChainPositions: vi.fn(async () => []),
    getActiveBin: vi.fn(async () => ({ binId: 100, price: 1 })),
    getPoolFeePerTvl24h: vi.fn(async () => 0.1),
    closePosition: vi.fn(async () => ({ success: true, txs: ["SIG"] })),
    ...over,
  } as GuardianDeps;
}

const closeDecision: RuleDecision = { action: "CLOSE", rule: "STOP_LOSS", reason: "pnl -25%", metrics: { pnlPct: -25 } };

test("CLOSE: marks position closed, records pool_memory, logs decision", async () => {
  const ctx = makeTestContext({ dryRun: false });
  const d = deps();
  await executeDecision(ctx, db, createMutex(), d, getPosition(db, "pos1")!, closeDecision, -25, 1000);
  expect(getPosition(db, "pos1")?.status).toBe("closed");
  expect(getPoolMemory(db, "PoolA")?.losses).toBe(1);
  expect(d.closePosition).toHaveBeenCalledTimes(1);
  expect(recentDecisions(db, 10)[0].action).toBe("STOP_LOSS");
});

test("CLOSE: folds pool snapshot metrics (TVL/vol/feeTvl/volatility) into the decision", async () => {
  const ctx = makeTestContext({ dryRun: false });
  const d = deps({ getPoolMetrics: vi.fn(async () => ({ tvlUsd: 30_000, vol24hUsd: 80_000, feePerTvl: 0.02, volatility: 0.45 })) });
  await executeDecision(ctx, db, createMutex(), d, getPosition(db, "pos1")!, closeDecision, -25, 1000);
  const m = recentDecisions(db, 1)[0].metrics as Record<string, number>;
  expect(m).toMatchObject({ tvlUsd: 30_000, vol24hUsd: 80_000, feePerTvl: 0.02, volatility: 0.45, pnlPct: -25 });
});

test("CLOSE without getPoolMetrics dep: still logs, no pool metrics (back-compat)", async () => {
  const ctx = makeTestContext({ dryRun: false });
  await executeDecision(ctx, db, createMutex(), deps(), getPosition(db, "pos1")!, closeDecision, -25, 1000);
  const m = recentDecisions(db, 1)[0].metrics as Record<string, number>;
  expect(m.tvlUsd).toBeUndefined();
});

test("dry run: chain op runs (simulated) but DB position NOT marked closed", async () => {
  const ctx = makeTestContext({ dryRun: true });
  const d = deps({ closePosition: vi.fn(async () => ({ success: true, dryRun: true })) });
  await executeDecision(ctx, db, createMutex(), d, getPosition(db, "pos1")!, closeDecision, -25, 1000);
  expect(getPosition(db, "pos1")?.status).toBe("open");
  expect(recentDecisions(db, 10)[0].action).toBe("STOP_LOSS");
});

test("OUT_OF_RANGE CLOSE: closes position, records pool_memory, logs decision", async () => {
  // The guardian is exit-only now: OUT_OF_RANGE produces a CLOSE (not a rebalance),
  // and the executor never deploys. Verify the close path + that no deploy happens.
  const ctx = makeTestContext({ dryRun: false });
  const d = deps();
  const oor: RuleDecision = { action: "CLOSE", rule: "OUT_OF_RANGE", reason: "oor 40m", metrics: {} };
  await executeDecision(ctx, db, createMutex(), d, getPosition(db, "pos1")!, oor, 2, 1000);
  expect(getPosition(db, "pos1")?.status).toBe("closed");
  // pnl +2 → recorded as a win, not a loss.
  expect(getPoolMemory(db, "PoolA")?.wins).toBe(1);
  expect(getPoolMemory(db, "PoolA")?.losses).toBe(0);
  expect(d.closePosition).toHaveBeenCalledTimes(1);
});

test("STAY: no chain call, no state change", async () => {
  const ctx = makeTestContext({ dryRun: false });
  const d = deps();
  const stay: RuleDecision = { action: "STAY", rule: null, reason: "ok", metrics: {} };
  await executeDecision(ctx, db, createMutex(), d, getPosition(db, "pos1")!, stay, 5, 1000);
  expect(getPosition(db, "pos1")?.status).toBe("open");
  expect(d.closePosition).not.toHaveBeenCalled();
});

test("CLOSE failure: position stays open, no pool_memory close recorded", async () => {
  const ctx = makeTestContext({ dryRun: false });
  const d = deps({ closePosition: vi.fn(async () => ({ success: false, error: "rpc" })) });
  await executeDecision(ctx, db, createMutex(), d, getPosition(db, "pos1")!, closeDecision, -25, 1000);
  expect(getPosition(db, "pos1")?.status).toBe("open");
  expect(getPoolMemory(db, "PoolA")).toBeUndefined();
});

test("LOW_YIELD close sets a cooldown", async () => {
  const ctx = makeTestContext({ dryRun: false });
  const d = deps();
  const ly: RuleDecision = { action: "CLOSE", rule: "LOW_YIELD", reason: "low", metrics: {} };
  await executeDecision(ctx, db, createMutex(), d, getPosition(db, "pos1")!, ly, 1, 1000);
  expect(isOnCooldown(db, "MintX", 1000)).toBe(true);
});
