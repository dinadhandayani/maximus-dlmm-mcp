# Maximus Deploy Capability Extensions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a price-range→bins helper (true −80/−90% for `spot_wide`) and a `deploy_token_side` MCP tool (deploy an already-bought token, single-side above the active bin) — making `spot_wide` and `token_side` fully executable.

**Architecture:** A small chain `computeBinRange` helper over the SDK; `deploy_position` resolves an optional `rangePct` to bins via it; a new `deploy_token_side` MCP tool reuses the existing `deployPosition` (token-only = `amountSol:0`, `amountBase>0`, bins above active — no chain change). Catalog marks both executable.

**Tech Stack:** TypeScript, Node ESM, `vitest`. Builds on the chain + mcp + strategy modules.

Spec: `docs/superpowers/specs/2026-06-16-maximus-deploy-extensions-design.md`. Sub-project 2 of 3.

---

## File Structure

- `src/chain/range.ts` — CREATE: `computeBinRange`.
- `src/strategy/catalog.ts` — MODIFY: `RangeRecipe.rangePct?`; `spot_wide.range.rangePct`; `token_side.executableNow = true`.
- `src/mcp/tools.ts` — MODIFY: `deploy_position` range resolution; new `deploy_token_side`.
- `test/**` — matching specs.

---

## Task 1: computeBinRange (chain)

**Files:**
- Create: `src/chain/range.ts`
- Test: `test/chain/range.test.ts`

- [ ] **Step 1: Write failing test `test/chain/range.test.ts`**

```typescript
import { expect, test } from "vitest";
import { computeBinRange } from "../../src/chain/range.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmPool } from "../../src/chain/types.js";

function ctxWith(pool: DlmmPool) {
  return makeTestContext({
    sdk: {
      DLMM: { create: async () => pool, getAllLbPairPositionsByUser: async () => new Map() },
      StrategyType: { Spot: 0 },
      getBinIdFromPrice: (price: number) => Math.round(price * 1000), // fake: bin = price*1000
      getPriceOfBinByBinId: () => ({ toString: () => "0" }),
      getBinArrayIndexesCoverage: () => [],
      getBinArrayKeysCoverage: () => [],
      BIN_ARRAY_FEE: 0.071,
    } as any,
  });
}

const POOL = "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC";

function pool(): DlmmPool {
  return {
    lbPair: { binStep: 100, tokenXMint: { toString: () => "X" }, tokenYMint: { toString: () => "Y" } },
    getActiveBin: async () => ({ binId: 1000, price: "1" }), // active price 1 → bin 1000 with the fake
    fromPricePerLamport: (n: number) => n,
  } as unknown as DlmmPool;
}

test("-85% / 0% → wide range below active, none above", async () => {
  const r = await computeBinRange(ctxWith(pool()), POOL, -85, 0);
  // lowerPrice = 1*0.15 = 0.15 → bin 150; binsBelow = 1000-150 = 850
  expect(r.binsBelow).toBe(850);
  // upperPrice = 1*1 = 1 → bin 1000; binsAbove = 0
  expect(r.binsAbove).toBe(0);
  expect(r.minBinId).toBe(150);
  expect(r.maxBinId).toBe(1000);
});

test("symmetric range yields bins on both sides", async () => {
  const r = await computeBinRange(ctxWith(pool()), POOL, -10, 10);
  // 0.9 → 900 (below 100), 1.1 → 1100 (above 100)
  expect(r.binsBelow).toBe(100);
  expect(r.binsAbove).toBe(100);
});

test("never returns negative bins", async () => {
  const r = await computeBinRange(ctxWith(pool()), POOL, 5, 10); // both above active
  expect(r.binsBelow).toBe(0);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/chain/range.test.ts`

- [ ] **Step 3: Implement `src/chain/range.ts`**

```typescript
import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";

export interface BinRange {
  minBinId: number;
  maxBinId: number;
  binsBelow: number;
  binsAbove: number;
}

/**
 * Convert a price range expressed as percentages around the active price into
 * bin offsets. `lowerPct` is typically negative (e.g. -85 = 85% below active),
 * `upperPct` >= 0. Uses the SDK's getBinIdFromPrice (roundDown for the lower
 * bound, roundUp for the upper) — the same convention the deploy path uses.
 */
export async function computeBinRange(
  ctx: ChainContext,
  poolAddress: string,
  lowerPct: number,
  upperPct: number,
): Promise<BinRange> {
  const pool = await ctx.sdk.DLMM.create(ctx.connection, new PublicKey(poolAddress));
  const active = await pool.getActiveBin();
  const activeBin = active.binId;
  const price = pool.fromPricePerLamport(Number(active.price.toString()));
  const binStep = pool.lbPair.binStep;
  const lowerPrice = price * (1 + lowerPct / 100);
  const upperPrice = price * (1 + upperPct / 100);
  const minBinId = ctx.sdk.getBinIdFromPrice(lowerPrice, binStep, true);
  const maxBinId = ctx.sdk.getBinIdFromPrice(upperPrice, binStep, false);
  return {
    minBinId,
    maxBinId,
    binsBelow: Math.max(0, activeBin - minBinId),
    binsAbove: Math.max(0, maxBinId - activeBin),
  };
}
```

- [ ] **Step 4: Run, confirm PASS (3 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(chain): computeBinRange (price %-range to bins)"`

---

## Task 2: catalog updates

**Files:**
- Modify: `src/strategy/catalog.ts`
- Modify test: `test/strategy/catalog.test.ts`

- [ ] **Step 1: Add failing tests to `test/strategy/catalog.test.ts`** (append):

```typescript
test("token_side is now executable", () => {
  expect(STRATEGIES.find((s) => s.id === "token_side")?.executableNow).toBe(true);
});

test("spot_wide carries a true rangePct recipe", () => {
  const sw = STRATEGIES.find((s) => s.id === "spot_wide");
  expect(sw?.range.rangePct).toEqual({ lowerPct: -85, upperPct: 0 });
});
```

(Note: the existing test "executableNow is false exactly for token_side and bid_ask_flip" must be UPDATED — token_side is now executable. Change that test's expectation to `["bid_ask_flip"]`.)

- [ ] **Step 2: Run, confirm FAIL** (token_side executableNow false; rangePct absent; and the old executableNow test now wrong). `npx vitest run test/strategy/catalog.test.ts`

- [ ] **Step 3: Edit `src/strategy/catalog.ts`**

(a) Add an optional `rangePct` to `RangeRecipe`:
```typescript
export interface RangeRecipe {
  binsBelow: number;
  binsAbove: number;
  rangePct?: { lowerPct: number; upperPct: number };
  note?: string;
}
```
(b) In the `spot_wide` entry, set its `range` to include `rangePct`:
```typescript
    range: { binsBelow: 60, binsAbove: 0, rangePct: { lowerPct: -85, upperPct: 0 }, note: "true range via rangePct; binsBelow is the fallback" },
```
(c) In the `token_side` entry, change `executableNow: false` to `executableNow: true`.

- [ ] **Step 4: Update the existing executableNow test** in `test/strategy/catalog.test.ts`:
Change
```typescript
  expect(notExecutable).toEqual(["bid_ask_flip", "token_side"]);
```
to
```typescript
  expect(notExecutable).toEqual(["bid_ask_flip"]);
```

- [ ] **Step 5: Run, confirm PASS.** `npx vitest run test/strategy/catalog.test.ts`
- [ ] **Step 6: `npm run typecheck && npm test` green.**
- [ ] **Step 7: Commit** `git add -A && git commit -m "feat(strategy): spot_wide rangePct; token_side executable"`

---

## Task 3: deploy_position range resolution (MCP)

**Files:**
- Modify: `src/mcp/tools.ts`
- Modify test: `test/mcp/tools.test.ts`

- [ ] **Step 1: Add a failing test to `test/mcp/tools.test.ts`** (append):

```typescript
test("deploy_position resolves rangePct to bins via computeBinRange", async () => {
  const initSpy = vi.fn(async () => ({}));
  const sdk = {
    DLMM: { create: async () => ({
      lbPair: { binStep: 100, tokenXMint: { toString: () => "MintX" }, tokenYMint: { toString: () => "So111" } },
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
    dryRun: true, sdk,
    connection: { getBalance: async () => 1000_000_000_000, getParsedTokenAccountsByOwner: async () => ({ value: [] }), getMultipleAccountsInfo: async () => [{ data: [] }] } as any,
  });
  // rangePct -10/+10 with the fake → binsBelow 100, binsAbove 100
  const res = (await tools.deploy_position.handler(tc(ctx), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", strategy: "spot", amountSol: 1, binsBelow: 5, binsAbove: 5,
    mcap: 5_000_000, rangePctLower: -10, rangePctUpper: 10,
  })) as { success: boolean; dryRun?: boolean; lowerBinId?: number; upperBinId?: number };
  // dry-run deploy returns the computed range: active 1000, -10%→900, +10%→1100
  expect(res.lowerBinId).toBe(900);
  expect(res.upperBinId).toBe(1100);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/mcp/tools.test.ts`

- [ ] **Step 3: Edit `deploy_position` in `src/mcp/tools.ts`**

(a) Add the import (with the other chain imports):
```typescript
import { computeBinRange } from "../chain/range.js";
```
(b) Add to `deploy_position.inputSchema` (after `binsAbove`):
```typescript
        rangePctLower: z.number().optional(),
        rangePctUpper: z.number().optional(),
```
(c) In the handler, AFTER the sizing guard passes and BEFORE the `deployPosition` call, resolve the bins. Replace the `deployPosition(t.ctx, {...})` call's `binsBelow`/`binsAbove` with resolved values:
```typescript
          let binsBelow = a.binsBelow as number;
          let binsAbove = a.binsAbove as number;
          if (a.rangePctLower !== undefined && a.rangePctUpper !== undefined) {
            try {
              const r = await computeBinRange(t.ctx, a.poolAddress as string, a.rangePctLower as number, a.rangePctUpper as number);
              binsBelow = r.binsBelow;
              binsAbove = r.binsAbove;
            } catch (e) {
              return { success: false, error: e instanceof Error ? e.message : String(e) };
            }
          }
          const res = await deployPosition(t.ctx, {
            poolAddress: a.poolAddress as string,
            strategy: a.strategy as "spot" | "curve" | "bid_ask",
            amountSol: a.amountSol as number,
            binsBelow,
            binsAbove,
          });
```
And the `insertPosition` `deploy_params` must record the RESOLVED bins (so guardian rebalance re-centers correctly):
```typescript
              deploy_params: { strategy: a.strategy, binsBelow, binsAbove, amountSol: a.amountSol },
```
Keep the rest (guard, success decision, return res) as-is.

- [ ] **Step 4: Run, confirm PASS.** `npx vitest run test/mcp/tools.test.ts`
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(mcp): deploy_position resolves rangePct to bins"`

---

## Task 4: deploy_token_side (MCP)

**Files:**
- Modify: `src/mcp/tools.ts`
- Modify test: `test/mcp/tools.test.ts`

- [ ] **Step 1: Add a failing test to `test/mcp/tools.test.ts`** (append):

```typescript
test("deploy_token_side deploys token-only (amountSol 0) and records a token position", async () => {
  const initSpy = vi.fn(async () => ({}));
  const sdk = {
    DLMM: { create: async () => ({
      lbPair: { binStep: 100, tokenXMint: { toString: () => "MintX" }, tokenYMint: { toString: () => "So111" } },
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
    connection: { getParsedAccountInfo: async () => ({ value: { data: { parsed: { info: { decimals: 6 } } } } }), getMultipleAccountsInfo: async () => [{ data: [] }] } as any,
    sendTx: vi.fn(async () => "SIG"),
  });
  const res = (await tools.deploy_token_side.handler(tc(ctx), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", amountBase: 1000, costSol: 2, binsAbove: 25,
  })) as { success: boolean; position?: string };
  expect(res.success).toBe(true);
  // token-only: amountSol 0 passed to deploy
  const params = initSpy.mock.calls[0][0] as { totalYAmount: { toString(): string } };
  expect(params.totalYAmount.toString()).toBe("0");
  // recorded a position with the SOL cost basis
  expect(getPosition(db, res.position!)?.deploy_amount_sol).toBe(2);
  expect(getPosition(db, res.position!)?.base_mint).toBe("MintX");
  expect(recentDecisions(db, 5)[0].action).toBe("deploy_token_side");
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/mcp/tools.test.ts`

- [ ] **Step 3: Add `deploy_token_side` to `src/mcp/tools.ts`** (alongside the other write tools):

```typescript
    deploy_token_side: {
      description: "Deploy an already-bought token single-side above the active bin (token-only liquidity).",
      inputSchema: {
        poolAddress: z.string(),
        baseMint: z.string(),
        amountBase: z.number().positive(),
        costSol: z.number().nonnegative(),
        binsAbove: z.number().int().positive().optional(),
        rangePctUpper: z.number().optional(),
        reason: z.string().optional(),
      },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          let binsAbove = (a.binsAbove as number | undefined) ?? 20;
          if (a.rangePctUpper !== undefined) {
            try {
              binsAbove = (await computeBinRange(t.ctx, a.poolAddress as string, 0, a.rangePctUpper as number)).binsAbove;
            } catch (e) {
              return { success: false, error: e instanceof Error ? e.message : String(e) };
            }
          }
          const res = await deployPosition(t.ctx, {
            poolAddress: a.poolAddress as string,
            strategy: "spot",
            amountSol: 0,
            amountBase: a.amountBase as number,
            binsBelow: 0,
            binsAbove,
          });
          if (res.success && res.position && !t.ctx.dryRun) {
            insertPosition(t.db, {
              id: res.position, pool: a.poolAddress as string, base_mint: a.baseMint as string, quote_mint: SOL_MINT,
              strategy: "token_side", bin_lower: res.lowerBinId ?? 0, bin_upper: res.upperBinId ?? 0,
              deploy_amount_sol: a.costSol as number,
              deploy_params: { side: "token", binsAbove, amountBase: a.amountBase, costSol: a.costSol },
              deployed_at: now,
            });
            recordDeploy(t.db, a.poolAddress as string, now);
          }
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "deploy_token_side", pool: a.poolAddress as string,
            position_id: res.position ?? null, summary: res.success ? "token-side deployed" : "deploy failed",
            reason: (a.reason as string) ?? "", metrics: { amountBase: a.amountBase as number, costSol: a.costSol as number, dryRun: t.ctx.dryRun, success: res.success },
          });
          return res;
        }),
    },
```

(`computeBinRange`, `deployPosition`, `insertPosition`, `recordDeploy`, `appendDecision`, `SOL_MINT` are imported already from Task 3 / existing imports. Confirm `SOL_MINT` is imported — it is, used by deploy_position.)

- [ ] **Step 4: Run, confirm PASS.** `npx vitest run test/mcp/tools.test.ts`
- [ ] **Step 5: Run FULL suite `npm test` + `npm run typecheck` + `npm run build` (all green).**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(mcp): deploy_token_side tool"`

---

## Done criteria

- `npm test` green: existing suites + `computeBinRange` + catalog + deploy range + token-side tests.
- `deploy_position` accepts `rangePctLower/Upper` and resolves them to bins (recording the resolved bins in `deploy_params`); literal bins still work.
- `deploy_token_side` deploys an already-held token single-side above the active bin with `amountSol: 0`, records a `strategy: "token_side"` position with the SOL cost basis, and logs a harness decision; dry-run logs without inserting.
- Catalog: `spot_wide.range.rangePct = { lowerPct: -85, upperPct: 0 }`; `token_side.executableNow = true`.
- `bid_ask_flip` remains the only non-executable strategy (sub-project 3).
