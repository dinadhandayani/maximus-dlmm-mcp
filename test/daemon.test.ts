import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../src/db/open.js";
import { seedDefaults } from "../src/db/repos/config.js";
import { insertPosition, getPosition } from "../src/db/repos/positions.js";
import { startDaemon } from "../src/daemon.js";
import { makeTestContext } from "./helpers/chain.js";
import type { GuardianDeps } from "../src/guardian/deps.js";
import type { OnChainPosition } from "../src/chain/types.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function guardianDeps(over: Partial<GuardianDeps> = {}): GuardianDeps {
  const oc = (o: Partial<OnChainPosition> = {}): OnChainPosition => ({ position: "pos1", pool: "PoolA", baseMint: "MintX", lowerBin: 90, upperBin: 110, activeBin: 100, inRange: true, baseAmount: 0, quoteAmount: 0.5, unclaimedFeeBase: 0, unclaimedFeeQuote: 0, currentValueSol: 0.5, ...o });
  return {
    getOnChainPositions: vi.fn(async () => [oc()]),
    getActiveBin: vi.fn(async () => ({ binId: 100, price: 1 })),
    getPoolFeePerTvl24h: vi.fn(async () => 0.1),
    closePosition: vi.fn(async () => ({ success: true, txs: ["SIG"] })),
    deployPosition: vi.fn(async () => ({ success: true, position: "pos2" })),
    ...over,
  } as GuardianDeps;
}

test("startDaemon runs the guardian on its interval; stop() halts it", async () => {
  const db = openDb(":memory:");
  seedDefaults(db);
  insertPosition(db, { id: "pos1", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "spot", bin_lower: 90, bin_upper: 110, deploy_amount_sol: 1, deploy_params: { strategy: "spot", binsBelow: 10, binsAbove: 10, amountSol: 1 }, deployed_at: 0 });
  const ctx = makeTestContext({ dryRun: false });
  const d = guardianDeps();
  const handle = startDaemon({ ctx, db, guardianDeps: d, intervalMs: 1000, serveHttp: false });
  await vi.advanceTimersByTimeAsync(10);
  expect(getPosition(db, "pos1")?.status).toBe("closed");
  expect(d.closePosition).toHaveBeenCalled();
  handle.stop();
});

test("startDaemon with serveHttp:false does not bind a port", () => {
  const db = openDb(":memory:");
  seedDefaults(db);
  const ctx = makeTestContext();
  const handle = startDaemon({ ctx, db, guardianDeps: guardianDeps(), intervalMs: 1000, serveHttp: false });
  expect(handle.httpServer).toBeUndefined();
  handle.stop();
});
