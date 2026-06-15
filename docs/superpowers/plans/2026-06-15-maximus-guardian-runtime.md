# Maximus Guardian Runtime (Plan 6)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wire the deterministic guardian: a tx-serializing mutex, derivation of `PositionState` from on-chain + DB data, an executor that performs the rule decision (CLOSE / REBALANCE / STAY) and records it, a per-cycle orchestrator over open positions, and a scheduler that runs the cycle on an interval without overlap.

**Architecture:** The guardian glues together the pure rule engine (Plan 2), the chain ops (Plans 3–4), the screening fee metric (Plan 5), and the DB repos (Plan 1). Chain operations are injected as a `GuardianDeps` object so the whole runtime is unit-testable with fakes (no SDK, no network, no real wallet). Every transaction-sending action runs inside a single shared async mutex; a per-position open-check prevents double-acting. `derivePositionState` is pure (data in → state out). PnL% is computed from the position's recorded `deploy_amount_sol` cost basis vs current on-chain value + unclaimed fees. In `DRY_RUN`, chain ops simulate (they already short-circuit) and the executor logs the decision but does NOT mutate DB position state.

**Tech Stack:** TypeScript, Node ESM, `vitest`. Builds on Plans 1–5.

This is Plan 6 of 7. Ships independently testable software: mutex + state derivation + executor + cycle + scheduler, all unit-tested against injected fakes and an in-memory DB. The daemon entrypoint + MCP server is Plan 7.

---

## Background

- Rule engine (Plan 2): `evaluateRules(state: PositionState, cfg: RuleConfig): RuleDecision` and `deriveCooldown(rule, {priorOorEvents}, cfg): CooldownSpec | null`. `PositionState = { pnlPct, peakPnlPct, inRange, minutesOutOfRange, feePerTvl24h, minutesOpen }`. Actions: CLOSE / REBALANCE / STAY. `metrics.invalid === true` means non-finite state → treat as skip+alert.
- Chain (Plans 3–4): `getOnChainPositions(ctx, {priceResolver}) → OnChainPosition[]` (`{position,pool,baseMint,lowerBin,upperBin,activeBin,inRange,baseAmount,quoteAmount,unclaimedFeeBase,unclaimedFeeQuote,currentValueSol}`); `closePosition(ctx,{positionAddress,poolAddress,baseMint}) → {success,...}`; `deployPosition(ctx,{poolAddress,strategy,amountSol,binsBelow,binsAbove}) → {success,position,lowerBinId,upperBinId,...}`; `claimFees`.
- Screening (Plan 5): `getPoolFeePerTvl24h(ctx, pool) → number | null` (fraction).
- DB (Plan 1): `listOpenPositions`, `getPosition`, `updatePeakPnl`, `closePosition(db,id,closedAt)`, `insertPosition`, `insertSnapshot`, `recentSnapshots`, `recordClose`, `recordDeploy`, `setCooldown`, `appendDecision`. Config: `getConfig(db) → RuntimeConfig`.

`positions.deploy_params` stores JSON `{ strategy, binsBelow, binsAbove, amountSol }` (written by the deploy path; the MCP plan wires the deploy tool, the guardian's rebalance reuses it).

---

## File Structure

- `src/guardian/mutex.ts` — `createMutex()` → `{ runExclusive }`.
- `src/guardian/state.ts` — `derivePositionState` + `minutesOutOfRangeFromSnapshots`.
- `src/guardian/deps.ts` — `GuardianDeps` interface + `realGuardianDeps`.
- `src/guardian/executor.ts` — `executeDecision`, `countPriorOorEvents`.
- `src/guardian/cycle.ts` — `runGuardianCycle`.
- `src/guardian/scheduler.ts` — `startGuardian`.
- `test/guardian/*.test.ts`.

---

## Task 1: tx-serializing mutex

**Files:** Create `src/guardian/mutex.ts`; Test `test/guardian/mutex.test.ts`.

- [ ] **Step 1: Write failing test `test/guardian/mutex.test.ts`**

```typescript
import { expect, test } from "vitest";
import { createMutex } from "../../src/guardian/mutex.js";

test("runExclusive serializes overlapping tasks (no interleave)", async () => {
  const m = createMutex();
  const log: string[] = [];
  const task = (id: string) =>
    m.runExclusive(async () => {
      log.push(`${id}-start`);
      await new Promise((r) => setTimeout(r, 5));
      log.push(`${id}-end`);
    });
  await Promise.all([task("A"), task("B")]);
  // B must not start until A ends
  expect(log).toEqual(["A-start", "A-end", "B-start", "B-end"]);
});

test("runExclusive returns the task result and releases on throw", async () => {
  const m = createMutex();
  expect(await m.runExclusive(async () => 42)).toBe(42);
  await expect(m.runExclusive(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
  // lock released after throw → next task runs
  expect(await m.runExclusive(async () => "ok")).toBe("ok");
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/guardian/mutex.test.ts`

- [ ] **Step 3: Implement `src/guardian/mutex.ts`**

```typescript
/** A minimal async mutex: serializes runExclusive callbacks via a promise chain. */
export interface Mutex {
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
}

export function createMutex(): Mutex {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    runExclusive<T>(fn: () => Promise<T>): Promise<T> {
      const run = tail.then(fn, fn); // run after prior settles (success or failure)
      // keep the chain alive but swallow errors on the chain itself
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}
```

- [ ] **Step 4: Run, confirm PASS (2 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(guardian): tx-serializing async mutex"`

---

## Task 2: derivePositionState

**Files:** Create `src/guardian/state.ts`; Test `test/guardian/state.test.ts`.

- [ ] **Step 1: Write failing test `test/guardian/state.test.ts`**

```typescript
import { expect, test } from "vitest";
import { derivePositionState, minutesOutOfRangeFromSnapshots } from "../../src/guardian/state.js";
import type { PositionRow, SnapshotRow } from "../../src/db/types.js";
import type { OnChainPosition } from "../../src/chain/types.js";

function posRow(over: Partial<PositionRow> = {}): PositionRow {
  return {
    id: "pos1", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", status: "open",
    strategy: "spot", bin_lower: 90, bin_upper: 110, deploy_amount_sol: 1, deploy_params: "{}",
    peak_pnl_pct: 0, deployed_at: 0, closed_at: null, ...over,
  };
}

function onchain(over: Partial<OnChainPosition> = {}): OnChainPosition {
  return {
    position: "pos1", pool: "PoolA", baseMint: "MintX", lowerBin: 90, upperBin: 110, activeBin: 100,
    inRange: true, baseAmount: 0, quoteAmount: 1.2, unclaimedFeeBase: 0, unclaimedFeeQuote: 0,
    currentValueSol: 1.2, ...over,
  };
}

test("pnlPct from cost basis: value 1.2 SOL on 1.0 deploy = +20%", () => {
  const s = derivePositionState(posRow({ deploy_amount_sol: 1 }), onchain({ currentValueSol: 1.2 }), 0.1, [], 60_000);
  expect(s.pnlPct).toBeCloseTo(20);
  expect(s.minutesOpen).toBeCloseTo(1); // 60_000ms / 60000
  expect(s.feePerTvl24h).toBe(0.1);
  expect(s.inRange).toBe(true);
});

test("peakPnlPct is max(stored, current)", () => {
  expect(derivePositionState(posRow({ peak_pnl_pct: 50 }), onchain({ currentValueSol: 1.2 }), 0.1, [], 0).peakPnlPct).toBe(50);
  expect(derivePositionState(posRow({ peak_pnl_pct: 5 }), onchain({ currentValueSol: 1.2 }), 0.1, [], 0).peakPnlPct).toBeCloseTo(20);
});

test("unclaimed fees count toward value (base fees priced via implied price)", () => {
  // value 2 SOL from 1 base @ price 2; quote 0; base fee 0.5 → +1 SOL fee value → total 3 on deploy 1 = +200%
  const oc = onchain({ baseAmount: 1, quoteAmount: 0, currentValueSol: 2, unclaimedFeeBase: 0.5, unclaimedFeeQuote: 0 });
  const s = derivePositionState(posRow({ deploy_amount_sol: 1 }), oc, 0.1, [], 0);
  expect(s.pnlPct).toBeCloseTo(200);
});

test("minutesOutOfRange: 0 when in range", () => {
  expect(minutesOutOfRangeFromSnapshots(true, [], 1000)).toBe(0);
});

test("minutesOutOfRange: from oldest consecutive out-of-range snapshot", () => {
  // snapshots newest-first; current is OOR. Two consecutive OOR snapshots at ts 100000 and 40000.
  const snaps: SnapshotRow[] = [
    { id: 2, position_id: "p", ts: 100_000, pnl_pct: 0, active_bin: 0, in_range: 0, fees_sol: 0 },
    { id: 1, position_id: "p", ts: 40_000, pnl_pct: 0, active_bin: 0, in_range: 0, fees_sol: 0 },
  ];
  // now = 160_000 → oldest consecutive OOR ts = 40_000 → (160000-40000)/60000 = 2 min
  expect(minutesOutOfRangeFromSnapshots(false, snaps, 160_000)).toBeCloseTo(2);
});

test("minutesOutOfRange: stops at the most recent in-range snapshot", () => {
  const snaps: SnapshotRow[] = [
    { id: 3, position_id: "p", ts: 100_000, pnl_pct: 0, active_bin: 0, in_range: 0, fees_sol: 0 },
    { id: 2, position_id: "p", ts: 70_000, pnl_pct: 0, active_bin: 0, in_range: 1, fees_sol: 0 }, // in range breaks the streak
    { id: 1, position_id: "p", ts: 40_000, pnl_pct: 0, active_bin: 0, in_range: 0, fees_sol: 0 },
  ];
  // streak is just ts 100_000 → (160000-100000)/60000 = 1 min
  expect(minutesOutOfRangeFromSnapshots(false, snaps, 160_000)).toBeCloseTo(1);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/guardian/state.test.ts`

- [ ] **Step 3: Implement `src/guardian/state.ts`**

```typescript
import type { PositionRow, SnapshotRow } from "../db/types.js";
import type { OnChainPosition } from "../chain/types.js";
import type { PositionState } from "./types.js";

/**
 * Minutes the position has been continuously out of range, derived from the
 * newest-first snapshot history. `currentInRange` is this tick's status. If in
 * range now, the streak is 0. Otherwise walk newest→older while still out of
 * range and measure from the oldest snapshot in that unbroken streak.
 */
export function minutesOutOfRangeFromSnapshots(
  currentInRange: boolean,
  snapshotsNewestFirst: SnapshotRow[],
  now: number,
): number {
  if (currentInRange) return 0;
  let oldestStreakTs = now;
  for (const s of snapshotsNewestFirst) {
    if (s.in_range === 1) break;
    oldestStreakTs = s.ts;
  }
  return Math.max(0, (now - oldestStreakTs) / 60_000);
}

/**
 * Build the rule-engine PositionState from the DB position row, current on-chain
 * data, the pool's 24h fee/TVL, recent snapshots, and now (ms). PnL% is measured
 * against the recorded SOL cost basis, counting current value + unclaimed fees.
 */
export function derivePositionState(
  position: PositionRow,
  onChain: OnChainPosition,
  feePerTvl24h: number,
  snapshotsNewestFirst: SnapshotRow[],
  now: number,
): PositionState {
  // Implied base price in SOL from the value identity currentValueSol = quote + base*price.
  const impliedPrice = onChain.baseAmount > 0 ? (onChain.currentValueSol - onChain.quoteAmount) / onChain.baseAmount : 0;
  const feeValueSol = onChain.unclaimedFeeQuote + onChain.unclaimedFeeBase * impliedPrice;
  const totalValueSol = onChain.currentValueSol + feeValueSol;
  const cost = position.deploy_amount_sol;
  const pnlPct = cost > 0 ? ((totalValueSol - cost) / cost) * 100 : 0;
  const peakPnlPct = Math.max(position.peak_pnl_pct, pnlPct);
  const minutesOutOfRange = minutesOutOfRangeFromSnapshots(onChain.inRange, snapshotsNewestFirst, now);
  const minutesOpen = Math.max(0, (now - position.deployed_at) / 60_000);
  return {
    pnlPct,
    peakPnlPct,
    inRange: onChain.inRange,
    minutesOutOfRange,
    feePerTvl24h,
    minutesOpen,
  };
}
```

- [ ] **Step 4: Run, confirm PASS (6 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(guardian): derivePositionState from on-chain + cost basis"`

---

## Task 3: GuardianDeps seam

**Files:** Create `src/guardian/deps.ts`; Test `test/guardian/deps.test.ts`.

- [ ] **Step 1: Write failing test `test/guardian/deps.test.ts`**

```typescript
import { expect, test } from "vitest";
import { realGuardianDeps } from "../../src/guardian/deps.js";

test("realGuardianDeps wires the real chain + screening fns", () => {
  const d = realGuardianDeps();
  expect(typeof d.getOnChainPositions).toBe("function");
  expect(typeof d.getActiveBin).toBe("function");
  expect(typeof d.getPoolFeePerTvl24h).toBe("function");
  expect(typeof d.closePosition).toBe("function");
  expect(typeof d.deployPosition).toBe("function");
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/guardian/deps.test.ts`

- [ ] **Step 3: Implement `src/guardian/deps.ts`**

```typescript
import { getOnChainPositions } from "../chain/positions.js";
import { getActiveBin } from "../chain/activeBin.js";
import { closePosition } from "../chain/close.js";
import { deployPosition } from "../chain/deploy.js";
import { getPoolFeePerTvl24h } from "../screening/feeMetrics.js";

/**
 * The chain/screening operations the guardian needs, injected so the runtime is
 * unit-testable with fakes. Production wiring uses realGuardianDeps().
 * `getActiveBin` is the price source for valuing the base side of a position
 * (without it, base holdings value at 0 → a healthy in-range position reads a
 * large false loss).
 */
export interface GuardianDeps {
  getOnChainPositions: typeof getOnChainPositions;
  getActiveBin: typeof getActiveBin;
  getPoolFeePerTvl24h: typeof getPoolFeePerTvl24h;
  closePosition: typeof closePosition;
  deployPosition: typeof deployPosition;
}

export function realGuardianDeps(): GuardianDeps {
  return { getOnChainPositions, getActiveBin, getPoolFeePerTvl24h, closePosition, deployPosition };
}
```

- [ ] **Step 4: Run, confirm PASS.**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(guardian): GuardianDeps injection seam"`

---

## Task 4: executeDecision

**Files:** Create `src/guardian/executor.ts`; Test `test/guardian/executor.test.ts`.

- [ ] **Step 1: Write failing test `test/guardian/executor.test.ts`**

```typescript
import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { insertPosition, getPosition } from "../../src/db/repos/positions.js";
import { getPoolMemory } from "../../src/db/repos/poolMemory.js";
import { isOnCooldown } from "../../src/db/repos/cooldowns.js";
import { recentDecisions } from "../../src/db/repos/decisions.js";
import { executeDecision, countPriorOorEvents } from "../../src/guardian/executor.js";
import { createMutex } from "../../src/guardian/mutex.js";
import { getConfig } from "../../src/db/repos/config.js";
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
    deployPosition: vi.fn(async () => ({ success: true, position: "pos2", lowerBinId: 95, upperBinId: 115 })),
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

test("dry run: chain op runs (simulated) but DB position NOT marked closed", async () => {
  const ctx = makeTestContext({ dryRun: true });
  const d = deps({ closePosition: vi.fn(async () => ({ success: true, dryRun: true })) });
  await executeDecision(ctx, db, createMutex(), d, getPosition(db, "pos1")!, closeDecision, -25, 1000);
  expect(getPosition(db, "pos1")?.status).toBe("open"); // not mutated in dry-run
  expect(recentDecisions(db, 10)[0].action).toBe("STOP_LOSS"); // still logged
});

test("REBALANCE: closes old, deploys new, inserts new open position", async () => {
  const ctx = makeTestContext({ dryRun: false });
  const d = deps();
  const rb: RuleDecision = { action: "REBALANCE", rule: "OUT_OF_RANGE", reason: "oor 40m", metrics: {} };
  await executeDecision(ctx, db, createMutex(), d, getPosition(db, "pos1")!, rb, 2, 1000);
  expect(getPosition(db, "pos1")?.status).toBe("closed");
  expect(getPosition(db, "pos2")?.status).toBe("open");
  expect(d.deployPosition).toHaveBeenCalledTimes(1);
});

test("STAY: no chain call, no state change, no decision row for STAY", async () => {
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
  expect(isOnCooldown(db, "PoolA", 1000)).toBe(true);
});

test("countPriorOorEvents counts prior REBALANCE decisions for the pool", () => {
  expect(countPriorOorEvents(db, "PoolA")).toBe(0);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/guardian/executor.test.ts`

- [ ] **Step 3: Implement `src/guardian/executor.ts`**

```typescript
import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import type { Mutex } from "./mutex.js";
import type { GuardianDeps } from "./deps.js";
import type { RuleDecision } from "./types.js";
import type { PositionRow } from "../db/types.js";
import { getConfig } from "../db/repos/config.js";
import { closePosition as dbClosePosition, getPosition, insertPosition } from "../db/repos/positions.js";
import { recordClose, recordDeploy } from "../db/repos/poolMemory.js";
import { setCooldown } from "../db/repos/cooldowns.js";
import { appendDecision } from "../db/repos/decisions.js";
import { deriveCooldown } from "./rules.js";

/** Count prior REBALANCE (out-of-range) decisions recorded for a pool. */
export function countPriorOorEvents(db: Database, pool: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM decisions WHERE pool = ? AND action = 'REBALANCE'")
    .get(pool) as { n: number };
  return row.n;
}

/**
 * Execute a guardian decision for one position under the shared mutex. CLOSE and
 * REBALANCE send transactions via the injected deps; STAY does nothing. In dry-run
 * the chain op simulates and the decision is logged, but DB position state is NOT
 * mutated. A re-check that the position is still open guards against double-acting.
 */
export async function executeDecision(
  ctx: ChainContext,
  db: Database,
  mutex: Mutex,
  deps: GuardianDeps,
  position: PositionRow,
  decision: RuleDecision,
  pnlPct: number,
  now: number,
): Promise<void> {
  if (decision.action === "STAY") return;

  await mutex.runExclusive(async () => {
    // Per-position lock: bail if it was closed since we evaluated.
    const fresh = getPosition(db, position.id);
    if (!fresh || fresh.status !== "open") return;

    const cfg = getConfig(db);
    const metrics = { ...decision.metrics, pnlPct } as Record<string, number | boolean>;

    if (decision.action === "CLOSE") {
      const res = await deps.closePosition(ctx, {
        positionAddress: position.id,
        poolAddress: position.pool,
        baseMint: position.base_mint,
      });
      appendDecision(db, {
        ts: now, actor: "guardian", action: decision.rule ?? "CLOSE", pool: position.pool,
        position_id: position.id, summary: decision.action, reason: decision.reason,
        metrics: { ...metrics, dryRun: ctx.dryRun, success: res.success },
      });
      if (res.success && !ctx.dryRun) {
        dbClosePosition(db, position.id, now);
        recordClose(db, position.pool, pnlPct);
        if (decision.rule) {
          const cd = deriveCooldown(decision.rule, { priorOorEvents: countPriorOorEvents(db, position.pool) }, cfg);
          if (cd) setCooldown(db, position.pool, now + cd.ms, cd.reason);
        }
      }
      return;
    }

    if (decision.action === "REBALANCE") {
      const priorOor = countPriorOorEvents(db, position.pool);
      const closeRes = await deps.closePosition(ctx, {
        positionAddress: position.id, poolAddress: position.pool, baseMint: position.base_mint,
      });
      appendDecision(db, {
        ts: now, actor: "guardian", action: "REBALANCE", pool: position.pool, position_id: position.id,
        summary: "rebalance", reason: decision.reason,
        metrics: { ...metrics, dryRun: ctx.dryRun, closeSuccess: closeRes.success },
      });
      if (!closeRes.success || ctx.dryRun) return;

      dbClosePosition(db, position.id, now);
      recordClose(db, position.pool, pnlPct);

      // Re-center: redeploy with the stored deploy params.
      const params = JSON.parse(position.deploy_params || "{}") as {
        strategy?: string; binsBelow?: number; binsAbove?: number; amountSol?: number;
      };
      const deployRes = await deps.deployPosition(ctx, {
        poolAddress: position.pool,
        strategy: (params.strategy as "spot" | "curve" | "bid_ask") ?? "spot",
        amountSol: params.amountSol ?? position.deploy_amount_sol,
        binsBelow: params.binsBelow ?? 10,
        binsAbove: params.binsAbove ?? 10,
      });
      if (deployRes.success && deployRes.position) {
        insertPosition(db, {
          id: deployRes.position, pool: position.pool, base_mint: position.base_mint,
          quote_mint: position.quote_mint, strategy: params.strategy ?? "spot",
          bin_lower: deployRes.lowerBinId ?? 0, bin_upper: deployRes.upperBinId ?? 0,
          deploy_amount_sol: params.amountSol ?? position.deploy_amount_sol,
          deploy_params: params, deployed_at: now,
        });
        recordDeploy(db, position.pool, now);
      }
      // After the 3rd OOR event, cool the pool down instead of churning.
      const cd = deriveCooldown("OUT_OF_RANGE", { priorOorEvents: priorOor }, cfg);
      if (cd) setCooldown(db, position.pool, now + cd.ms, cd.reason);
      return;
    }
  });
}
```

- [ ] **Step 4: Run, confirm PASS (7 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(guardian): executeDecision (close/rebalance) under mutex"`

---

## Task 5: runGuardianCycle

**Files:** Create `src/guardian/cycle.ts`; Test `test/guardian/cycle.test.ts`.

- [ ] **Step 1: Write failing test `test/guardian/cycle.test.ts`**

```typescript
import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { insertPosition, getPosition } from "../../src/db/repos/positions.js";
import { seedDefaults, setConfig } from "../../src/db/repos/config.js";
import { latestSnapshot } from "../../src/db/repos/snapshots.js";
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
    deployPosition: vi.fn(async () => ({ success: true, position: "pos2", lowerBinId: 95, upperBinId: 115 })),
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
  // value 0.5 SOL on 1.0 deploy = -50% → below slPct -20
  const d = deps({ getOnChainPositions: vi.fn(async () => [oc({ currentValueSol: 0.5 })]) });
  await runGuardianCycle(ctx, db, createMutex(), d, 60_000);
  expect(getPosition(db, "pos1")?.status).toBe("closed");
  expect(d.closePosition).toHaveBeenCalledTimes(1);
});

test("on-chain position with no matching DB row is ignored", async () => {
  const ctx = makeTestContext({ dryRun: false });
  const d = deps({ getOnChainPositions: vi.fn(async () => [oc({ position: "ghost", currentValueSol: 0.1 })]) });
  await runGuardianCycle(ctx, db, createMutex(), d, 60_000);
  // pos1 untouched (no on-chain data for it), ghost ignored (no DB row)
  expect(getPosition(db, "pos1")?.status).toBe("open");
  expect(d.closePosition).not.toHaveBeenCalled();
});

test("missing fee metric does not trigger LOW_YIELD (fail-safe)", async () => {
  const ctx = makeTestContext({ dryRun: false });
  // old position, in range, fee metric null → must NOT close for low yield
  const d = deps({ getPoolFeePerTvl24h: vi.fn(async () => null) });
  await runGuardianCycle(ctx, db, createMutex(), d, 7_200_000); // 120 min old
  expect(getPosition(db, "pos1")?.status).toBe("open");
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/guardian/cycle.test.ts`

- [ ] **Step 3: Implement `src/guardian/cycle.ts`**

```typescript
import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import type { Mutex } from "./mutex.js";
import type { GuardianDeps } from "./deps.js";
import { getConfig } from "../db/repos/config.js";
import { listOpenPositions, updatePeakPnl } from "../db/repos/positions.js";
import { insertSnapshot, recentSnapshots } from "../db/repos/snapshots.js";
import { evaluateRules } from "./rules.js";
import { derivePositionState } from "./state.js";
import { executeDecision } from "./executor.js";

const SNAPSHOT_LOOKBACK = 240; // ~ enough history for OOR-streak measurement

/**
 * One guardian management pass: for each open position with on-chain data, record
 * a snapshot, derive its state, evaluate the deterministic rules, and execute any
 * non-STAY decision. Read failures and missing data fail safe (skip, never crash).
 */
export async function runGuardianCycle(
  ctx: ChainContext,
  db: Database,
  mutex: Mutex,
  deps: GuardianDeps,
  now: number,
): Promise<void> {
  const cfg = getConfig(db);
  const open = listOpenPositions(db);
  if (open.length === 0) return;

  // Value the base side of each position using the pool's active-bin price (in SOL).
  // Without this, base holdings value at 0 and a healthy position reads a false loss.
  const priceCache = new Map<string, number>();
  const priceResolver = async (pool: string): Promise<number> => {
    if (priceCache.has(pool)) return priceCache.get(pool) as number;
    let price = 0;
    try {
      price = (await deps.getActiveBin(ctx, pool)).price;
    } catch {
      price = 0;
    }
    priceCache.set(pool, price);
    return price;
  };

  let onChain;
  try {
    onChain = await deps.getOnChainPositions(ctx, { priceResolver });
  } catch {
    return; // transient read failure: skip this cycle
  }
  const byId = new Map(onChain.map((p) => [p.position, p]));

  for (const position of open) {
    const oc = byId.get(position.id);
    if (!oc) continue; // no on-chain data this tick → skip

    // Fee metric (fail-safe: missing → treat as "at threshold", so LOW_YIELD won't fire).
    let feePerTvl24h: number;
    try {
      feePerTvl24h = (await deps.getPoolFeePerTvl24h(ctx, position.pool)) ?? cfg.lowYieldThreshold;
    } catch {
      feePerTvl24h = cfg.lowYieldThreshold;
    }

    // Read history BEFORE recording this tick; oc.inRange is the current status.
    const snaps = recentSnapshots(db, position.id, SNAPSHOT_LOOKBACK);
    const state = derivePositionState(position, oc, feePerTvl24h, snaps, now);

    insertSnapshot(db, {
      position_id: position.id, ts: now, pnl_pct: state.pnlPct, active_bin: oc.activeBin,
      in_range: oc.inRange, fees_sol: oc.unclaimedFeeQuote,
    });
    updatePeakPnl(db, position.id, state.pnlPct);

    const decision = evaluateRules(state, cfg);
    if (decision.metrics.invalid === true) {
      // Non-finite state: skip + leave an audit trail (alerting wired in the daemon).
      continue;
    }
    await executeDecision(ctx, db, mutex, deps, position, decision, state.pnlPct, now);
  }
}
```

Note on the snapshot/streak ordering: `recentSnapshots` is read BEFORE inserting this tick's snapshot, and `derivePositionState` measures the out-of-range streak from `oc.inRange` (current) plus that history — so the current tick is counted via `currentInRange`, and history extends it. The snapshot is then recorded with the real `pnlPct`.

Compatibility note for the cycle test: the fee-metric fail-safe means the "missing fee metric" test stays open (no LOW_YIELD); the stop-loss test drives `currentValueSol` low enough that PnL crosses `slPct` regardless of base price (it uses quote-only value).

- [ ] **Step 4: Run, confirm PASS (4 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(guardian): runGuardianCycle management pass"`

---

## Task 6: startGuardian scheduler

**Files:** Create `src/guardian/scheduler.ts`; Test `test/guardian/scheduler.test.ts`.

- [ ] **Step 1: Write failing test `test/guardian/scheduler.test.ts`**

```typescript
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { startGuardian } from "../../src/guardian/scheduler.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test("runs the cycle on the interval and stop() halts it", async () => {
  const cycle = vi.fn(async () => {});
  const handle = startGuardian({ intervalMs: 1000, cycle });
  expect(cycle).toHaveBeenCalledTimes(1); // immediate first run
  await vi.advanceTimersByTimeAsync(1000);
  expect(cycle).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect(cycle).toHaveBeenCalledTimes(3);
  handle.stop();
  await vi.advanceTimersByTimeAsync(5000);
  expect(cycle).toHaveBeenCalledTimes(3); // no more after stop
});

test("does not overlap: a slow cycle is not re-entered", async () => {
  let active = 0;
  let maxConcurrent = 0;
  const cycle = vi.fn(async () => {
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    await new Promise((r) => setTimeout(r, 2500)); // longer than the interval
    active -= 1;
  });
  const handle = startGuardian({ intervalMs: 1000, cycle });
  await vi.advanceTimersByTimeAsync(5000);
  handle.stop();
  expect(maxConcurrent).toBe(1); // never re-entered while busy
});

test("a throwing cycle does not stop the loop", async () => {
  let n = 0;
  const cycle = vi.fn(async () => {
    n += 1;
    if (n === 1) throw new Error("boom");
  });
  const handle = startGuardian({ intervalMs: 1000, cycle });
  await vi.advanceTimersByTimeAsync(1000);
  handle.stop();
  expect(cycle).toHaveBeenCalledTimes(2); // survived the first throw
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/guardian/scheduler.test.ts`

- [ ] **Step 3: Implement `src/guardian/scheduler.ts`**

```typescript
export interface GuardianHandle {
  stop: () => void;
}

export interface StartGuardianOptions {
  intervalMs: number;
  cycle: () => Promise<void>;
}

/**
 * Run `cycle` immediately, then every intervalMs. Never overlaps (a still-running
 * cycle is skipped, not re-entered) and never lets a thrown cycle stop the loop.
 */
export function startGuardian(opts: StartGuardianOptions): GuardianHandle {
  let busy = false;
  let stopped = false;

  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      await opts.cycle();
    } catch {
      // swallow: a failed cycle must not kill the scheduler
    } finally {
      busy = false;
    }
  };

  void tick(); // immediate first run
  const timer = setInterval(() => void tick(), opts.intervalMs);

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
```

- [ ] **Step 4: Run, confirm PASS (3 tests).**
- [ ] **Step 5: Run FULL suite `npm test` + `npm run typecheck` (all green).**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(guardian): non-overlapping interval scheduler"`

---

## Done criteria

- `npm test` green: Plans 1–5 suites + guardian runtime tests.
- The mutex serializes all tx-sending; the per-position open-check prevents double-acting.
- `derivePositionState` computes PnL% from the recorded SOL cost basis (value + unclaimed fees), peak as max(stored, current), minutesOutOfRange from the snapshot streak, minutesOpen from deployed_at.
- The cycle: skips positions with no on-chain data, fails safe on missing fee metric (no false LOW_YIELD), skips non-finite state, and records a snapshot + decision audit trail.
- The scheduler runs immediately + on interval, never overlaps, never dies on a thrown cycle.
- In `DRY_RUN`, decisions are logged but DB position state is not mutated.
- Note for Plan 7: the daemon constructs one `ChainContext`, one mutex (shared with MCP write tools), `realGuardianDeps()`, and calls `startGuardian({ intervalMs: config.guardianIntervalMs, cycle: () => runGuardianCycle(ctx, db, mutex, deps, Date.now()) })`.
