# Maximus Bid-Ask Flip Lifecycle Implementation Plan

> ⚠️ **ABANDONED (2026-06-22).** The flip lifecycle was removed from the codebase.
> This plan is kept for history only. See `docs/strategy-recipes.md`
> ("Abandoned: bid_ask_flip") and `CLAUDE.md`.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the managed bid-ask flip cycle: deploy a SOL bid-leg, and have the guardian flip it (close-without-swap + redeploy the opposite side) as price passes through the range, bounded by `maxFlips`, with STOP_LOSS still protecting.

**Architecture:** A pure `evaluateFlip` (leg + range → flip action), an `executeFlip` that closes-keep-asset + redeploys the opposite side using the freed balance delta, a `runFlipPosition` router (STOP_LOSS or flip or hold), guardian-cycle routing of managed positions, and a `deploy_flip` MCP tool. All dry-run-guarded; flips never escape the shared mutex.

**Tech Stack:** TypeScript, Node ESM, `vitest`. Builds on the guardian + chain + mcp + strategy modules.

Spec: `docs/superpowers/specs/2026-06-16-maximus-flip-lifecycle-design.md`. Sub-project 3 of 3 (final).

---

## File Structure

- `src/db/repos/config.ts` — MODIFY: `maxFlips` key.
- `src/guardian/flip.ts` — CREATE: `evaluateFlip`, `executeFlip`, `runFlipPosition`.
- `src/guardian/deps.ts` — MODIFY: add `getWalletBalances`.
- `src/guardian/cycle.ts` — MODIFY: route managed positions to `runFlipPosition`.
- `src/mcp/tools.ts` — MODIFY: `deploy_flip` tool.
- `src/strategy/catalog.ts` — MODIFY: `bid_ask_flip.executableNow = true`.
- `test/**` — matching specs.

---

## Task 1: maxFlips config

**Files:** Modify `src/db/repos/config.ts`; Modify test `test/db/repos/config.test.ts`.

- [ ] **Step 1: Append test to `test/db/repos/config.test.ts`:**
```typescript
test("maxFlips default seeds", () => {
  expect(DEFAULT_CONFIG.maxFlips).toBe(6);
  seedDefaults(db);
  expect(getConfig(db).maxFlips).toBe(6);
});
```
- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/db/repos/config.test.ts`
- [ ] **Step 3:** In `src/db/repos/config.ts` add `maxFlips: number;` to `RuntimeConfig` (after `maxPositionSol`) and `maxFlips: 6,` to `DEFAULT_CONFIG` (after `maxPositionSol`).
- [ ] **Step 4: Run, confirm PASS.**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(config): maxFlips key"`

---

## Task 2: evaluateFlip (pure)

**Files:** Create `src/guardian/flip.ts`; Test `test/guardian/flip.test.ts`.

- [ ] **Step 1: Write failing test `test/guardian/flip.test.ts`**
```typescript
import { expect, test } from "vitest";
import { evaluateFlip } from "../../src/guardian/flip.js";

test("sol-leg flips to token when active falls below the range", () => {
  expect(evaluateFlip({ leg: "sol", inRange: false, activeBin: 80, lowerBin: 90, upperBin: 100 })).toBe("FLIP_TO_TOKEN");
});
test("sol-leg holds while in range or above", () => {
  expect(evaluateFlip({ leg: "sol", inRange: true, activeBin: 95, lowerBin: 90, upperBin: 100 })).toBe("HOLD");
  expect(evaluateFlip({ leg: "sol", inRange: false, activeBin: 120, lowerBin: 90, upperBin: 100 })).toBe("HOLD");
});
test("token-leg flips to sol when active rises above the range", () => {
  expect(evaluateFlip({ leg: "token", inRange: false, activeBin: 130, lowerBin: 100, upperBin: 120 })).toBe("FLIP_TO_SOL");
});
test("token-leg holds while in range or below", () => {
  expect(evaluateFlip({ leg: "token", inRange: true, activeBin: 110, lowerBin: 100, upperBin: 120 })).toBe("HOLD");
  expect(evaluateFlip({ leg: "token", inRange: false, activeBin: 90, lowerBin: 100, upperBin: 120 })).toBe("HOLD");
});
```
- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/guardian/flip.test.ts`
- [ ] **Step 3: Create `src/guardian/flip.ts` with `evaluateFlip` (the rest of the file is added in Task 4):**
```typescript
export type FlipLeg = "sol" | "token";
export type FlipAction = "FLIP_TO_TOKEN" | "FLIP_TO_SOL" | "HOLD";

export interface FlipState {
  leg: FlipLeg;
  inRange: boolean;
  activeBin: number;
  lowerBin: number;
  upperBin: number;
}

/**
 * Decide the next flip move. A sol-leg (bids below) converts to token once the
 * active bin falls below the whole range; a token-leg (asks above) converts to
 * SOL once the active bin rises above the whole range. Otherwise hold.
 */
export function evaluateFlip(f: FlipState): FlipAction {
  if (f.leg === "sol" && !f.inRange && f.activeBin < f.lowerBin) return "FLIP_TO_TOKEN";
  if (f.leg === "token" && !f.inRange && f.activeBin > f.upperBin) return "FLIP_TO_SOL";
  return "HOLD";
}
```
- [ ] **Step 4: Run, confirm PASS (4 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(guardian): evaluateFlip"`

---

## Task 3: GuardianDeps += getWalletBalances

**Files:** Modify `src/guardian/deps.ts`; Modify test `test/guardian/deps.test.ts`.

- [ ] **Step 1: Add to `test/guardian/deps.test.ts`** the assertion `expect(typeof d.getWalletBalances).toBe("function");` inside the existing test.
- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/guardian/deps.test.ts`
- [ ] **Step 3: Edit `src/guardian/deps.ts`:** add `import { getWalletBalances } from "../chain/balances.js";`; add `getWalletBalances: typeof getWalletBalances;` to the `GuardianDeps` interface; add `getWalletBalances` to the `realGuardianDeps()` return object.
- [ ] **Step 4: Run, confirm PASS.**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(guardian): add getWalletBalances to GuardianDeps"`

---

## Task 4: executeFlip + runFlipPosition

**Files:** Modify `src/guardian/flip.ts`; Test `test/guardian/flipExec.test.ts`.

- [ ] **Step 1: Write failing test `test/guardian/flipExec.test.ts`**
```typescript
import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { insertPosition, getPosition } from "../../src/db/repos/positions.js";
import { seedDefaults } from "../../src/db/repos/config.js";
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
const state = (pnl = 5): PositionState => ({ pnlPct: pnl, peakPnlPct: pnl, inRange: false, minutesOutOfRange: 0, feePerTvl24h: 0.1, minutesOpen: 10 });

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
  expect(close.mock.calls[0][1]).toMatchObject({ skipSwap: true });
  const dp = deploy.mock.calls[0][1] as { amountSol: number; amountBase: number; binsAbove: number };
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
  expect(close.mock.calls[0][1]).not.toMatchObject({ skipSwap: true }); // swap to SOL on stop-loss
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
  expect(close.mock.calls[0][1]).not.toMatchObject({ skipSwap: true });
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
```
Add the import for `getConfig` at the top of the test: `import { getConfig } from "../../src/db/repos/config.js";`

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/guardian/flipExec.test.ts`

- [ ] **Step 3: Append to `src/guardian/flip.ts`** (keep `evaluateFlip`):
```typescript
import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { SOL_MINT } from "../chain/context.js";
import type { Mutex } from "./mutex.js";
import type { GuardianDeps } from "./deps.js";
import type { PositionRow } from "../db/types.js";
import type { OnChainPosition } from "../chain/types.js";
import type { PositionState } from "./types.js";
import type { RuntimeConfig } from "../db/repos/config.js";
import { getPosition, closePosition as dbClosePosition, insertPosition } from "../db/repos/positions.js";
import { recordClose, recordDeploy } from "../db/repos/poolMemory.js";
import { appendDecision } from "../db/repos/decisions.js";

interface FlipParams {
  leg: FlipLeg;
  flipCount: number;
  span: number;
}

/** Close a flip position fully to SOL and end the cycle (stop-loss or maxFlips). */
async function closeToSol(
  ctx: ChainContext,
  db: Database,
  deps: GuardianDeps,
  position: PositionRow,
  pnlPct: number,
  action: string,
  reason: string,
  now: number,
): Promise<void> {
  const res = await deps.closePosition(ctx, {
    positionAddress: position.id,
    poolAddress: position.pool,
    baseMint: position.base_mint,
  });
  appendDecision(db, {
    ts: now, actor: "guardian", action, pool: position.pool, position_id: position.id,
    summary: "flip cycle end", reason, metrics: { pnlPct, dryRun: ctx.dryRun, success: res.success },
  });
  if (res.success && !ctx.dryRun) {
    dbClosePosition(db, position.id, now);
    recordClose(db, position.pool, pnlPct);
  }
}

/** Execute one flip: close-keep-asset, then redeploy the opposite side using the
 *  freed balance delta (never the whole wallet). */
async function executeFlip(
  ctx: ChainContext,
  db: Database,
  deps: GuardianDeps,
  position: PositionRow,
  action: "FLIP_TO_TOKEN" | "FLIP_TO_SOL",
  fp: FlipParams,
  pnlPct: number,
  now: number,
): Promise<void> {
  const balBefore = await deps.getWalletBalances(ctx);
  const tokenBefore = balBefore.tokens.find((t) => t.mint === position.base_mint)?.amount ?? 0;
  const solBefore = balBefore.solBalance;

  const closeRes = await deps.closePosition(ctx, {
    positionAddress: position.id, poolAddress: position.pool, baseMint: position.base_mint, skipSwap: true,
  });
  if (!closeRes.success) {
    appendDecision(db, {
      ts: now, actor: "guardian", action: "flip", pool: position.pool, position_id: position.id,
      summary: "flip close failed", reason: action, metrics: { dryRun: ctx.dryRun, closeSuccess: false },
    });
    return; // leave the position; retried next cycle
  }
  appendDecision(db, {
    ts: now, actor: "guardian", action: "flip", pool: position.pool, position_id: position.id,
    summary: action, reason: `flip #${fp.flipCount + 1}`, metrics: { pnlPct, dryRun: ctx.dryRun, closeSuccess: true },
  });
  if (ctx.dryRun) return;

  dbClosePosition(db, position.id, now);
  const balAfter = await deps.getWalletBalances(ctx);

  let deployRes;
  let newLeg: FlipLeg;
  if (action === "FLIP_TO_TOKEN") {
    const tokenAfter = balAfter.tokens.find((t) => t.mint === position.base_mint)?.amount ?? 0;
    const freedToken = Math.max(0, tokenAfter - tokenBefore);
    newLeg = "token";
    deployRes = await deps.deployPosition(ctx, {
      poolAddress: position.pool, strategy: "bid_ask", amountSol: 0, amountBase: freedToken, binsBelow: 0, binsAbove: fp.span,
    });
  } else {
    const freedSol = Math.max(0, balAfter.solBalance - solBefore);
    newLeg = "sol";
    deployRes = await deps.deployPosition(ctx, {
      poolAddress: position.pool, strategy: "bid_ask", amountSol: freedSol, binsBelow: fp.span, binsAbove: 0,
    });
  }

  if (deployRes.success && deployRes.position) {
    insertPosition(db, {
      id: deployRes.position, pool: position.pool, base_mint: position.base_mint, quote_mint: SOL_MINT,
      strategy: "bid_ask_flip", bin_lower: deployRes.lowerBinId ?? 0, bin_upper: deployRes.upperBinId ?? 0,
      deploy_amount_sol: position.deploy_amount_sol,
      deploy_params: { managed: "bid_ask_flip", leg: newLeg, flipCount: fp.flipCount + 1, span: fp.span, baseMint: position.base_mint },
      deployed_at: now,
    });
    recordDeploy(db, position.pool, now);
  } else {
    appendDecision(db, {
      ts: now, actor: "guardian", action: "flip", pool: position.pool, position_id: position.id,
      summary: "flip redeploy failed", reason: "capital freed in wallet", metrics: { redeploySuccess: false },
    });
  }
}

/** Route a managed flip position: stop-loss ends it; else flip or hold; maxFlips ends it. */
export async function runFlipPosition(
  ctx: ChainContext,
  db: Database,
  mutex: Mutex,
  deps: GuardianDeps,
  position: PositionRow,
  onChain: OnChainPosition,
  state: PositionState,
  cfg: RuntimeConfig,
  now: number,
): Promise<void> {
  await mutex.runExclusive(async () => {
    const fresh = getPosition(db, position.id);
    if (!fresh || fresh.status !== "open") return;

    const params = JSON.parse(position.deploy_params || "{}") as { leg?: FlipLeg; flipCount?: number; span?: number };
    const fp: FlipParams = { leg: params.leg ?? "sol", flipCount: params.flipCount ?? 0, span: params.span ?? 20 };

    if (state.pnlPct <= cfg.slPct) {
      await closeToSol(ctx, db, deps, position, state.pnlPct, "STOP_LOSS", `pnl ${state.pnlPct}% <= ${cfg.slPct}%`, now);
      return;
    }

    const action = evaluateFlip({
      leg: fp.leg, inRange: onChain.inRange, activeBin: onChain.activeBin, lowerBin: onChain.lowerBin, upperBin: onChain.upperBin,
    });
    if (action === "HOLD") return;

    if (fp.flipCount >= cfg.maxFlips) {
      await closeToSol(ctx, db, deps, position, state.pnlPct, "flip_end", `reached maxFlips ${cfg.maxFlips}`, now);
      return;
    }

    await executeFlip(ctx, db, deps, position, action, fp, state.pnlPct, now);
  });
}
```

- [ ] **Step 4: Run, confirm PASS (5 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(guardian): executeFlip + runFlipPosition (flip lifecycle)"`

---

## Task 5: cycle routing

**Files:** Modify `src/guardian/cycle.ts`; Modify test `test/guardian/cycle.test.ts`.

- [ ] **Step 1: Append test to `test/guardian/cycle.test.ts`:**
```typescript
test("managed flip position routes to the flip path (not evaluateRules)", async () => {
  const ctx = makeTestContext({ dryRun: false });
  // a sol-leg flip position, active fallen below range → should flip (deploy called), not OOR/STAY
  insertPosition(db, { id: "flip1", pool: "PoolF", base_mint: "MintF", quote_mint: "So111", strategy: "bid_ask_flip", bin_lower: 90, bin_upper: 110, deploy_amount_sol: 1, deploy_params: { managed: "bid_ask_flip", leg: "sol", flipCount: 0, span: 20, baseMint: "MintF" }, deployed_at: 0 });
  const d = deps({
    getOnChainPositions: vi.fn(async () => [{ position: "flip1", pool: "PoolF", baseMint: "MintF", lowerBin: 90, upperBin: 110, activeBin: 80, inRange: false, baseAmount: 100, quoteAmount: 0, unclaimedFeeBase: 0, unclaimedFeeQuote: 0, currentValueSol: 1 }]),
    getWalletBalances: vi.fn(async () => ({ wallet: "w", solBalance: 0, tokens: [{ mint: "MintF", amount: 100, decimals: 6, usd: null }] })),
  });
  await runGuardianCycle(ctx, db, createMutex(), d, 60_000);
  expect(getPosition(db, "flip1")?.status).toBe("closed"); // flipped → old closed
  expect(d.deployPosition).toHaveBeenCalled(); // redeployed opposite leg
});
```
(This file already imports `insertPosition`, `getPosition`, `runGuardianCycle`, `createMutex`, `makeTestContext`, `vi`, and has a `deps()` helper. Reuse them. The flip position uses pool "PoolF" so it doesn't collide with the existing "pos1"/"PoolA" fixture.)

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/guardian/cycle.test.ts`

- [ ] **Step 3: Edit `src/guardian/cycle.ts`:**
Add the import: `import { runFlipPosition } from "./flip.js";`
In the per-position loop, AFTER `const state = derivePositionState(...)` + `insertSnapshot` + `updatePeakPnl`, and BEFORE the `const decision = evaluateRules(...)` block, route managed positions:
```typescript
    let managed = false;
    try {
      managed = (JSON.parse(position.deploy_params || "{}") as { managed?: string }).managed === "bid_ask_flip";
    } catch {
      managed = false;
    }
    if (managed) {
      await runFlipPosition(ctx, db, mutex, deps, position, oc, state, cfg, now);
      continue;
    }

    const decision = evaluateRules(state, cfg);
    // ... existing invalid-guard + executeDecision unchanged ...
```
(Keep the existing `evaluateRules` + `metrics.invalid` skip + `executeDecision` for non-managed positions exactly as they are.)

- [ ] **Step 4: Run, confirm PASS.** `npx vitest run test/guardian/cycle.test.ts`
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(guardian): route managed flip positions in the cycle"`

---

## Task 6: deploy_flip tool + catalog

**Files:** Modify `src/mcp/tools.ts`, `src/strategy/catalog.ts`; Modify tests `test/mcp/tools.test.ts`, `test/strategy/catalog.test.ts`.

- [ ] **Step 1: Add tests.**
To `test/strategy/catalog.test.ts` (append):
```typescript
test("bid_ask_flip is now executable", () => {
  expect(STRATEGIES.find((s) => s.id === "bid_ask_flip")?.executableNow).toBe(true);
});
```
ALSO update the existing "executableNow is false exactly..." test: it should now assert `notExecutable` equals `[]` (empty — all strategies executable). Change its expectation to `expect(notExecutable).toEqual([]);`.

To `test/mcp/tools.test.ts` (append):
```typescript
test("deploy_flip deploys a SOL bid-leg tagged managed", async () => {
  const initSpy = vi.fn(async () => ({}));
  const sdk = {
    DLMM: { create: async () => ({
      lbPair: { binStep: 100, tokenXMint: { toString: () => "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" }, tokenYMint: { toString: () => "So111" } },
      getActiveBin: async () => ({ binId: 1000, price: "1" }),
      fromPricePerLamport: (n: number) => n,
      initializePositionAndAddLiquidityByStrategy: initSpy,
      addLiquidityByStrategyChunkable: vi.fn(async () => [{}]),
      createExtendedEmptyPosition: vi.fn(async () => [{}]),
    }), getAllLbPairPositionsByUser: async () => new Map() },
    StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 },
    getBinIdFromPrice: (price: number) => Math.round(price * 1000),
    getPriceOfBinByBinId: () => ({ toString: () => "0" }),
    getBinArrayKeysCoverage: () => [{}],
    getBinArrayIndexesCoverage: () => [],
    BIN_ARRAY_FEE: 0.071,
  } as any;
  const ctx = makeTestContext({
    dryRun: false, sdk,
    connection: { getBalance: async () => 100_000_000_000, getParsedTokenAccountsByOwner: async () => ({ value: [] }), getMultipleAccountsInfo: async () => [{ data: [] }] } as any,
    sendTx: vi.fn(async () => "SIG"),
  });
  const res = (await tools.deploy_flip.handler(tc(ctx), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", amountSol: 1, mcap: 5_000_000, binsBelow: 20,
  })) as { success: boolean; position?: string };
  expect(res.success).toBe(true);
  const np = getPosition(db, res.position!);
  expect(np?.strategy).toBe("bid_ask_flip");
  expect(JSON.parse(np!.deploy_params)).toMatchObject({ managed: "bid_ask_flip", leg: "sol", flipCount: 0, span: 20 });
  expect(recentDecisions(db, 5)[0].action).toBe("deploy_flip");
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/strategy/catalog.test.ts test/mcp/tools.test.ts`

- [ ] **Step 3: Edit `src/strategy/catalog.ts`:** change `bid_ask_flip.executableNow` from `false` to `true`.

- [ ] **Step 4: Add `deploy_flip` to `src/mcp/tools.ts`** (alongside the other write tools). It mirrors `deploy_position`'s guard pattern but tags the position managed:
```typescript
    deploy_flip: {
      description: "Deploy a managed bid-ask flip: SOL bid-leg below the active bin; the guardian flips it as price passes through the range.",
      inputSchema: {
        poolAddress: z.string(),
        baseMint: z.string(),
        amountSol: z.number().positive(),
        mcap: z.number(),
        binsBelow: z.number().int().positive().optional(),
        reason: z.string().optional(),
      },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          let walletSol = 0;
          try {
            walletSol = (await getWalletBalances(t.ctx)).solBalance;
          } catch {
            walletSol = 0;
          }
          const guard = sizingGuard(a.amountSol as number, a.mcap as number, walletSol, getConfig(t.db));
          if (!guard.ok) {
            appendDecision(t.db, {
              ts: now, actor: "harness", action: "deploy_flip", pool: a.poolAddress as string,
              position_id: null, summary: "deploy refused", reason: guard.reason ?? "size guard",
              metrics: { amountSol: a.amountSol as number, mcap: a.mcap as number, refused: true },
            });
            return { success: false, error: guard.reason };
          }
          const span = (a.binsBelow as number | undefined) ?? 20;
          const res = await deployPosition(t.ctx, {
            poolAddress: a.poolAddress as string, strategy: "bid_ask", amountSol: a.amountSol as number, binsBelow: span, binsAbove: 0,
          });
          if (res.success && res.position && !t.ctx.dryRun) {
            insertPosition(t.db, {
              id: res.position, pool: a.poolAddress as string, base_mint: a.baseMint as string, quote_mint: SOL_MINT,
              strategy: "bid_ask_flip", bin_lower: res.lowerBinId ?? 0, bin_upper: res.upperBinId ?? 0,
              deploy_amount_sol: a.amountSol as number,
              deploy_params: { managed: "bid_ask_flip", leg: "sol", flipCount: 0, span, baseMint: a.baseMint },
              deployed_at: now,
            });
            recordDeploy(t.db, a.poolAddress as string, now);
          }
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "deploy_flip", pool: a.poolAddress as string,
            position_id: res.position ?? null, summary: res.success ? "flip deployed" : "deploy failed",
            reason: (a.reason as string) ?? "", metrics: { amountSol: a.amountSol as number, dryRun: t.ctx.dryRun, success: res.success },
          });
          return res;
        }),
    },
```
(`sizingGuard`, `getWalletBalances`, `getConfig`, `deployPosition`, `insertPosition`, `recordDeploy`, `appendDecision`, `SOL_MINT` are all already imported.)

- [ ] **Step 5: Run, confirm PASS.** `npx vitest run test/strategy/catalog.test.ts test/mcp/tools.test.ts`
- [ ] **Step 6: Run FULL suite `npm test` + `npm run typecheck` + `npm run build` (all green).**
- [ ] **Step 7: Commit** `git add -A && git commit -m "feat(mcp): deploy_flip tool; bid_ask_flip executable"`

---

## Done criteria

- `npm test` green: existing suites + flip + flipExec + cycle routing + deploy_flip tests.
- `evaluateFlip` correctly detects sol→token (below) and token→sol (above) conversions.
- `executeFlip` closes-keep-asset and redeploys the opposite side using only the freed balance delta; redeploy failure leaves capital safe in the wallet; dry-run logs without mutating.
- `runFlipPosition`: STOP_LOSS ends the cycle; flips while under `maxFlips`; closes to SOL at `maxFlips`; holds otherwise; under the shared mutex with a per-position open re-check.
- The guardian cycle routes managed flip positions to the flip path and leaves non-managed positions on the SL/TP/OOR/LOW_YIELD path.
- `deploy_flip` deploys the SOL bid-leg (sizingGuard enforced), tagged `managed: "bid_ask_flip", leg: "sol", flipCount: 0`.
- All six catalog strategies are now `executableNow`.
- The strategy work (sub-projects 1–3) is complete: catalog + sizing + signals + deploy extensions + flip lifecycle.
