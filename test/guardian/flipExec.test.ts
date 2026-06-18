import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { insertPosition, getPosition } from "../../src/db/repos/positions.js";
import { seedDefaults, getConfig } from "../../src/db/repos/config.js";
import { recentDecisions } from "../../src/db/repos/decisions.js";
import { runFlipPosition } from "../../src/guardian/flip.js";
import { createMutex } from "../../src/guardian/mutex.js";
import { makeTestContext } from "../helpers/chain.js";
import type { GuardianDeps } from "../../src/guardian/deps.js";
import type { OnChainPosition } from "../../src/chain/types.js";
import type { PositionState } from "../../src/guardian/types.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
  seedDefaults(db);
  insertPosition(db, { id: "pos1", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "bid_ask_flip", bin_lower: 90, bin_upper: 110, deploy_amount_sol: 1, deploy_params: { managed: "bid_ask_flip", leg: "sol", flipCount: 0, span: 20, baseMint: "MintX" }, deployed_at: 0 });
});

function deps(over: Partial<GuardianDeps> = {}): GuardianDeps {
  return {
    getOnChainPositions: vi.fn(async () => []),
    getActiveBin: vi.fn(async () => ({ binId: 80, price: 1 })),
    getPoolFeePerTvl24h: vi.fn(async () => 0.1),
    getWalletBalances: vi.fn(async () => ({ wallet: "w", solBalance: 0, tokens: [{ mint: "MintX", amount: 0, decimals: 6, usd: null }] })),
    closePosition: vi.fn(async () => ({ success: true, txs: ["SIG"] })),
    deployPosition: vi.fn(async () => ({ success: true, position: "pos2", lowerBinId: 60, upperBinId: 80 })),
    ...over,
  } as GuardianDeps;
}

function oc(over: Partial<OnChainPosition> = {}): OnChainPosition {
  return { position: "pos1", pool: "PoolA", baseMint: "MintX", lowerBin: 90, upperBin: 110, activeBin: 80, inRange: false, baseAmount: 0, quoteAmount: 0, unclaimedFeeBase: 0, unclaimedFeeQuote: 0, currentValueSol: 1, ...over };
}
const state = (pnl = 5): PositionState => ({ pnlPct: pnl, peakPnlPct: pnl, inRange: false, minutesOutOfRange: 0, feePerTvl24h: 0.1, minutesOpen: 10, quoteFrac: 0.5 });

test("FLIP_TO_TOKEN: closes (skipSwap) and redeploys token-only; new token leg inserted", async () => {
  const close = vi.fn(async () => ({ success: true, txs: ["SIG"] }));
  const deploy = vi.fn(async () => ({ success: true, position: "pos2", lowerBinId: 60, upperBinId: 80 }));
  // wallet: 0 token before close, 500 token after (freed delta = 500)
  const getBal = vi.fn();
  getBal.mockResolvedValueOnce({ wallet: "w", solBalance: 1, tokens: [{ mint: "MintX", amount: 0, decimals: 6, usd: null }] });
  getBal.mockResolvedValueOnce({ wallet: "w", solBalance: 1, tokens: [{ mint: "MintX", amount: 500, decimals: 6, usd: null }] });
  const d = deps({ closePosition: close, deployPosition: deploy, getWalletBalances: getBal });
  const ctx = makeTestContext({ dryRun: false });
  await runFlipPosition(ctx, db, createMutex(), d, getPosition(db, "pos1")!, oc({ activeBin: 80 }), state(5), getConfig(db), 1000);
  expect((close.mock.calls[0] as unknown[])[1]).toMatchObject({ skipSwap: true });
  const dp = (deploy.mock.calls[0] as unknown[])[1] as { amountSol: number; amountBase: number; binsAbove: number };
  expect(dp.amountSol).toBe(0);
  expect(dp.amountBase).toBe(500); // freed delta
  expect(dp.binsAbove).toBe(20); // span
  expect(getPosition(db, "pos1")?.status).toBe("closed");
  const np = getPosition(db, "pos2");
  expect(np?.status).toBe("open");
  expect(JSON.parse(np!.deploy_params)).toMatchObject({ leg: "token", flipCount: 1, managed: "bid_ask_flip" });
});

test("STOP_LOSS ends the cycle: closes (swap) and does not flip", async () => {
  const close = vi.fn(async () => ({ success: true, txs: ["SIG"] }));
  const deploy = vi.fn();
  const d = deps({ closePosition: close, deployPosition: deploy });
  const ctx = makeTestContext({ dryRun: false });
  await runFlipPosition(ctx, db, createMutex(), d, getPosition(db, "pos1")!, oc(), state(-25), getConfig(db), 1000);
  expect((close.mock.calls[0] as unknown[])[1]).not.toMatchObject({ skipSwap: true }); // swap to SOL on stop-loss
  expect(deploy).not.toHaveBeenCalled();
  expect(getPosition(db, "pos1")?.status).toBe("closed");
});

test("HOLD when in range: nothing happens", async () => {
  const d = deps();
  const ctx = makeTestContext({ dryRun: false });
  await runFlipPosition(ctx, db, createMutex(), d, getPosition(db, "pos1")!, oc({ inRange: true, activeBin: 95 }), state(2), getConfig(db), 1000);
  expect(getPosition(db, "pos1")?.status).toBe("open");
  expect(d.deployPosition).not.toHaveBeenCalled();
});

test("at maxFlips: closes to SOL instead of flipping", async () => {
  insertPosition(db, { id: "posMax", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "bid_ask_flip", bin_lower: 90, bin_upper: 110, deploy_amount_sol: 1, deploy_params: { managed: "bid_ask_flip", leg: "sol", flipCount: 6, span: 20, baseMint: "MintX" }, deployed_at: 0 });
  const close = vi.fn(async () => ({ success: true, txs: ["SIG"] }));
  const deploy = vi.fn();
  const d = deps({ closePosition: close, deployPosition: deploy });
  const ctx = makeTestContext({ dryRun: false });
  await runFlipPosition(ctx, db, createMutex(), d, getPosition(db, "posMax")!, oc({ position: "posMax", activeBin: 80 }), state(5), getConfig(db), 1000);
  expect((close.mock.calls[0] as unknown[])[1]).not.toMatchObject({ skipSwap: true });
  expect(deploy).not.toHaveBeenCalled();
  expect(getPosition(db, "posMax")?.status).toBe("closed");
});

test("dry-run: logs but does not mutate position or redeploy", async () => {
  const d = deps();
  const ctx = makeTestContext({ dryRun: true });
  await runFlipPosition(ctx, db, createMutex(), d, getPosition(db, "pos1")!, oc({ activeBin: 80 }), state(5), getConfig(db), 1000);
  expect(getPosition(db, "pos1")?.status).toBe("open");
  expect(recentDecisions(db, 5)[0].action).toBe("flip");
});

test("FLIP_TO_SOL: closes (skipSwap) and redeploys SOL bids with freed SOL delta", async () => {
  // token-leg position, active risen above the range
  insertPosition(db, { id: "tok1", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "bid_ask_flip", bin_lower: 100, bin_upper: 120, deploy_amount_sol: 1, deploy_params: { managed: "bid_ask_flip", leg: "token", flipCount: 1, span: 20, baseMint: "MintX" }, deployed_at: 0 });
  const close = vi.fn(async () => ({ success: true, txs: ["SIG"] }));
  const deploy = vi.fn(async () => ({ success: true, position: "tok2", lowerBinId: 110, upperBinId: 130 }));
  const getBal = vi.fn();
  getBal.mockResolvedValueOnce({ wallet: "w", solBalance: 1, tokens: [] });   // before close
  getBal.mockResolvedValueOnce({ wallet: "w", solBalance: 4, tokens: [] });   // after close: +3 SOL freed
  const d = deps({ closePosition: close, deployPosition: deploy, getWalletBalances: getBal });
  const ctx = makeTestContext({ dryRun: false });
  const ocTok: OnChainPosition = { position: "tok1", pool: "PoolA", baseMint: "MintX", lowerBin: 100, upperBin: 120, activeBin: 130, inRange: false, baseAmount: 0, quoteAmount: 4, unclaimedFeeBase: 0, unclaimedFeeQuote: 0, currentValueSol: 4 };
  await runFlipPosition(ctx, db, createMutex(), d, getPosition(db, "tok1")!, ocTok, state(5), getConfig(db), 1000);
  expect((close.mock.calls[0] as unknown[])[1]).toMatchObject({ skipSwap: true });
  const dp = (deploy.mock.calls[0] as unknown[])[1] as { amountSol: number; binsBelow: number; binsAbove: number };
  expect(dp.amountSol).toBe(3);   // freed SOL delta (4-1)
  expect(dp.binsBelow).toBe(20);  // span
  expect(dp.binsAbove).toBe(0);
  expect(getPosition(db, "tok1")?.status).toBe("closed");
  expect(JSON.parse(getPosition(db, "tok2")!.deploy_params)).toMatchObject({ leg: "sol", flipCount: 2 });
});

test("redeploy failure: old position closed, no new position, capital safe", async () => {
  const close = vi.fn(async () => ({ success: true, txs: ["SIG"] }));
  const deploy = vi.fn(async () => ({ success: false, error: "deploy failed" }));
  const getBal = vi.fn();
  getBal.mockResolvedValueOnce({ wallet: "w", solBalance: 1, tokens: [{ mint: "MintX", amount: 0, decimals: 6, usd: null }] });
  getBal.mockResolvedValueOnce({ wallet: "w", solBalance: 1, tokens: [{ mint: "MintX", amount: 500, decimals: 6, usd: null }] });
  const d = deps({ closePosition: close, deployPosition: deploy, getWalletBalances: getBal });
  const ctx = makeTestContext({ dryRun: false });
  await runFlipPosition(ctx, db, createMutex(), d, getPosition(db, "pos1")!, oc({ activeBin: 80 }), state(5), getConfig(db), 1000);
  expect(getPosition(db, "pos1")?.status).toBe("closed"); // old closed
  // no new open position exists
  const { listOpenPositions } = await import("../../src/db/repos/positions.js");
  expect(listOpenPositions(db)).toHaveLength(0);
});
