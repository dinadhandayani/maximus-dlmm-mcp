# Claim-Fee Auto-Swap Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After `claimFees` claims a position's base-token fee, auto-swap it to SOL (capped to the freed delta), gated by a SOL-value threshold so dust isn't swapped.

**Architecture:** Mirror `close.ts`'s auto-swap inside `claimFees`: measure the base-balance delta the claim frees, value it in SOL via the DLMM pool's active-bin price, and `swapToken` it to SOL only when the value clears `minSwapSol`. Best-effort, dry-run no-op, `skipSwap`-able.

**Tech Stack:** TypeScript / Node ESM, better-sqlite3, vitest, Solana web3.js, `@meteora-ag/dlmm` (mocked in tests).

## Global Constraints

- ESM: relative imports use the `.js` extension even from `.ts` sources.
- No test signs a real tx or hits the network — inject `ChainContext` and `vi.spyOn` the directly-imported `getWalletBalances` / `swapToken` (mirror `test/chain/close.test.ts`).
- Money-safety: the swap is capped to the measured freed delta (`baseAfter - baseBefore`), NEVER the whole wallet. Auto-swap is best-effort — a swap/price/balance failure must NOT fail the already-successful claim. Dry-run / paper = no swap (the existing `claimFees` dry-run early-return stays). All of this runs under the existing tx mutex (the `claim_fees` tool wraps the handler in `mutex.runExclusive`).
- Threshold: swap only when `freed × priceInSol >= minSwapSol`; otherwise keep the token and set `swapSkipped`.
- `minSwapSol` default `0.01`. Valuation uses the pool's active-bin price (`pool.getActiveBin()` + `fromPricePerLamport`), not a Jupiter pre-quote.
- The `claim_fees` tool's existing `claimed_fees_sol` recording is unchanged (the swap changes wallet composition, not PnL — no double-count).
- Each task ends green: `npm run typecheck` and `npm test` pass before commit.

---

### Task 1: `minSwapSol` config

**Files:**
- Modify: `src/db/repos/config.ts`
- Test: `test/db/repos/config.test.ts`, `test/mcp/tools.test.ts`

**Interfaces:**
- Produces: `RuntimeConfig.minSwapSol: number` (default `0.01`).

- [ ] **Step 1: Write the failing tests**

In `test/db/repos/config.test.ts`, append:

```typescript
test("minSwapSol defaults to 0.01", () => {
  seedDefaults(db);
  expect(getConfig(db).minSwapSol).toBe(0.01);
});
```

In `test/mcp/tools.test.ts`, append:

```typescript
test("update_config rejects a non-numeric minSwapSol (anti-poison)", async () => {
  const ctx = makeTestContext();
  const r = await tools.update_config.handler(tc(ctx), { key: "minSwapSol", value: "abc" });
  expect((r as { success: boolean }).success).toBe(false);
});
```

- [ ] **Step 2: Run to verify fail**

Run: `npx vitest run test/db/repos/config.test.ts test/mcp/tools.test.ts -t "minSwapSol"`
Expected: FAIL — key absent.

- [ ] **Step 3: Implement**

In `src/db/repos/config.ts`, add to the `RuntimeConfig` interface (near `rebalanceSlippageBps`, with the other swap/execution knobs):

```typescript
  rebalanceSlippageBps: number;
  minSwapSol: number;           // min SOL value of a claimed base fee before auto-swapping it (dust guard)
```

And to `DEFAULT_CONFIG` (near `rebalanceSlippageBps`):

```typescript
  rebalanceSlippageBps: 100,
  minSwapSol: 0.01,
```

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run test/db/repos/config.test.ts test/mcp/tools.test.ts -t "minSwapSol"`
Expected: PASS (both).

- [ ] **Step 5: Typecheck + commit**

```bash
npm run typecheck
git add src/db/repos/config.ts test/db/repos/config.test.ts test/mcp/tools.test.ts
git commit -m "feat(claim): minSwapSol config (dust guard, default 0.01)"
```

---

### Task 2: Auto-swap in `claimFees`

**Files:**
- Modify: `src/chain/claim.ts`
- Test: `test/chain/claim.test.ts` (create)

**Interfaces:**
- Produces: `ClaimArgs` += `baseMint?: string`, `skipSwap?: boolean`, `minSwapSol?: number`; `ClaimResult` += `autoSwapped?: boolean`, `solReceived?: number`, `swapSkipped?: string`. The new `ClaimArgs` fields are optional, so existing `claimFees({ positionAddress, poolAddress })` callers still compile.

- [ ] **Step 1: Write the failing test**

Create `test/chain/claim.test.ts`:

```typescript
import { expect, test, vi } from "vitest";
import { claimFees } from "../../src/chain/claim.js";
import { makeTestContext } from "../helpers/chain.js";
import { SOL_MINT } from "../../src/chain/context.js";
import type { DlmmPool } from "../../src/chain/types.js";
import * as balancesMod from "../../src/chain/balances.js";
import * as swapMod from "../../src/chain/swap.js";

const POOL = "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC";
const POS = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const BASE = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function poolMock(over: Partial<DlmmPool> = {}): DlmmPool {
  return {
    getPosition: vi.fn(async () => ({ publicKey: { toString: () => POS }, positionData: {} })),
    claimSwapFee: vi.fn(async () => [{}]), // one tx -> claimed:true
    getActiveBin: vi.fn(async () => ({ binId: 5, price: { toString: () => "0.1" } })),
    fromPricePerLamport: (n: number) => n, // price in SOL = 0.1
    ...over,
  } as unknown as DlmmPool;
}

function ctxWith(pool: DlmmPool, over = {}) {
  const base = makeTestContext(over);
  return makeTestContext({
    ...over,
    sdk: { ...base.sdk, DLMM: { ...base.sdk.DLMM, create: async () => pool } } as any,
  });
}

function balPair(before: number, after: number) {
  const getBal = vi.spyOn(balancesMod, "getWalletBalances");
  getBal.mockResolvedValueOnce({ wallet: "w", solBalance: 0, tokens: [{ mint: BASE, amount: before, decimals: 6, usd: null }] });
  getBal.mockResolvedValueOnce({ wallet: "w", solBalance: 0, tokens: [{ mint: BASE, amount: after, decimals: 6, usd: null }] });
  return getBal;
}

test("dry run: no claim, no swap", async () => {
  const swapSpy = vi.spyOn(swapMod, "swapToken");
  const ctx = ctxWith(poolMock(), { dryRun: true, sendTx: vi.fn() });
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE });
  expect(out.dryRun).toBe(true);
  expect(swapSpy).not.toHaveBeenCalled();
  swapSpy.mockRestore();
});

test("freed value >= minSwapSol: swaps the freed delta to SOL", async () => {
  const ctx = ctxWith(poolMock(), { dryRun: false, sendTx: vi.fn(async () => "SIG") });
  const getBal = balPair(10, 30); // freed = 20 base; value = 20 * 0.1 = 2.0 SOL
  const swapSpy = vi.spyOn(swapMod, "swapToken").mockResolvedValue({ success: true, amountOut: 1.9 } as any);
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, minSwapSol: 0.01 });
  expect(out.autoSwapped).toBe(true);
  expect(out.solReceived).toBe(1.9);
  expect(swapSpy).toHaveBeenCalledTimes(1);
  expect(swapSpy.mock.calls[0][1].amount).toBe(20); // freed delta, not 30
  expect(swapSpy.mock.calls[0][1].outputMint).toBe(SOL_MINT);
  getBal.mockRestore();
  swapSpy.mockRestore();
});

test("freed value < minSwapSol: skips swap, claim still succeeds", async () => {
  const ctx = ctxWith(poolMock(), { dryRun: false, sendTx: vi.fn(async () => "SIG") });
  const getBal = balPair(10, 10.05); // freed 0.05 base * 0.1 = 0.005 SOL < 0.01
  const swapSpy = vi.spyOn(swapMod, "swapToken");
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, minSwapSol: 0.01 });
  expect(out.success).toBe(true);
  expect(out.autoSwapped).toBeUndefined();
  expect(out.swapSkipped).toBe("below minSwapSol");
  expect(swapSpy).not.toHaveBeenCalled();
  getBal.mockRestore();
  swapSpy.mockRestore();
});

test("skipSwap: never swaps", async () => {
  const ctx = ctxWith(poolMock(), { dryRun: false, sendTx: vi.fn(async () => "SIG") });
  const swapSpy = vi.spyOn(swapMod, "swapToken");
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, skipSwap: true, minSwapSol: 0 });
  expect(out.success).toBe(true);
  expect(swapSpy).not.toHaveBeenCalled();
  swapSpy.mockRestore();
});

test("baseMint == SOL: no swap", async () => {
  const ctx = ctxWith(poolMock(), { dryRun: false, sendTx: vi.fn(async () => "SIG") });
  const swapSpy = vi.spyOn(swapMod, "swapToken");
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: SOL_MINT });
  expect(out.success).toBe(true);
  expect(swapSpy).not.toHaveBeenCalled();
  swapSpy.mockRestore();
});

test("no fee txs (claimed:false): no swap", async () => {
  const ctx = ctxWith(poolMock({ claimSwapFee: vi.fn(async () => []) }), { dryRun: false, sendTx: vi.fn() });
  const getBal = vi.spyOn(balancesMod, "getWalletBalances").mockResolvedValue({ wallet: "w", solBalance: 0, tokens: [] });
  const swapSpy = vi.spyOn(swapMod, "swapToken");
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE });
  expect(out.claimed).toBe(false);
  expect(swapSpy).not.toHaveBeenCalled();
  getBal.mockRestore();
  swapSpy.mockRestore();
});

test("swap failure: claim still success, swapSkipped set", async () => {
  const ctx = ctxWith(poolMock(), { dryRun: false, sendTx: vi.fn(async () => "SIG") });
  const getBal = balPair(10, 30);
  const swapSpy = vi.spyOn(swapMod, "swapToken").mockRejectedValue(new Error("jup down"));
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, minSwapSol: 0.01 });
  expect(out.success).toBe(true);
  expect(out.swapSkipped).toBe("swap error");
  getBal.mockRestore();
  swapSpy.mockRestore();
});
```

- [ ] **Step 2: Run to verify fail**

Run: `npx vitest run test/chain/claim.test.ts`
Expected: FAIL — `claimFees` does not yet swap (no `autoSwapped`/`swapSkipped`; the new `ClaimArgs` fields are ignored).

- [ ] **Step 3: Implement**

Replace the entire `src/chain/claim.ts` with:

```typescript
import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import { SOL_MINT } from "./context.js";
import { getWalletBalances } from "./balances.js";
import { swapToken } from "./swap.js";

export interface ClaimArgs {
  positionAddress: string;
  poolAddress: string;
  /** Base-token mint; required to auto-swap the claimed base fee to SOL. */
  baseMint?: string;
  /** Skip the base->SOL auto-swap after claiming (default false). */
  skipSwap?: boolean;
  /** Min SOL value of the freed base before swapping (dust guard; default 0). */
  minSwapSol?: number;
}

export interface ClaimResult {
  success: boolean;
  dryRun?: boolean;
  claimed?: boolean;
  txs?: string[];
  error?: string;
  autoSwapped?: boolean;
  solReceived?: number;
  swapSkipped?: string;
}

/** Claim accrued swap fees for a position, then (live only, best-effort) swap the
 *  freed base-token fee to SOL when its value clears minSwapSol. Honors ctx.dryRun. */
export async function claimFees(ctx: ChainContext, args: ClaimArgs): Promise<ClaimResult> {
  if (ctx.dryRun) {
    return { success: true, dryRun: true };
  }
  try {
    const pool = await ctx.sdk.DLMM.create(ctx.connection, new PublicKey(args.poolAddress));

    const willSwap = !args.skipSwap && !!args.baseMint && args.baseMint !== SOL_MINT;
    let baseBefore = 0;
    if (willSwap) {
      const pre = await getWalletBalances(ctx);
      baseBefore = pre.tokens.find((t) => t.mint === args.baseMint)?.amount ?? 0;
    }

    const positionData = await pool.getPosition(new PublicKey(args.positionAddress));
    const txs = await pool.claimSwapFee({ owner: ctx.wallet.publicKey, position: positionData });
    if (txs.length === 0) {
      return { success: true, claimed: false, txs: [] };
    }
    const sigs: string[] = [];
    for (const tx of txs) {
      sigs.push(await ctx.sendTx(tx, [ctx.wallet]));
    }
    const result: ClaimResult = { success: true, claimed: true, txs: sigs };

    if (willSwap) {
      try {
        const balances = await getWalletBalances(ctx);
        const baseAfter = balances.tokens.find((t) => t.mint === args.baseMint)?.amount ?? 0;
        const freed = baseAfter - baseBefore;
        if (freed > 0) {
          const active = await pool.getActiveBin();
          const priceInSol = pool.fromPricePerLamport(Number(active.price.toString()));
          const freedSol = freed * priceInSol;
          if (freedSol >= (args.minSwapSol ?? 0)) {
            const swap = await swapToken(ctx, {
              inputMint: args.baseMint as string,
              outputMint: SOL_MINT,
              amount: freed,
            });
            if (swap.success) {
              result.autoSwapped = true;
              result.solReceived = swap.amountOut;
            }
          } else {
            result.swapSkipped = "below minSwapSol";
          }
        }
      } catch {
        // Auto-swap is best-effort; the claim already succeeded.
        result.swapSkipped = "swap error";
      }
    }
    return result;
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}
```

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run test/chain/claim.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 5: Typecheck + full suite + commit**

```bash
npm run typecheck && npm test
git add src/chain/claim.ts test/chain/claim.test.ts
git commit -m "feat(claim): auto-swap claimed base fee to SOL, threshold-gated + best-effort"
```

---

### Task 3: Wire the `claim_fees` tool

**Files:**
- Modify: `src/mcp/tools.ts` (the `claim_fees` handler)
- Test: `test/mcp/tools.test.ts`

**Interfaces:**
- Consumes: `claimFees` with the new `ClaimArgs` (Task 2), `cfg.minSwapSol` (Task 1).

- [ ] **Step 1: Write the failing test**

In `test/mcp/tools.test.ts`, add the import at the top (with the other imports):

```typescript
import * as claimMod from "../../src/chain/claim.js";
```

And append:

```typescript
test("claim_fees passes baseMint, skipSwap, and minSwapSol to claimFees", async () => {
  const { insertPosition } = await import("../../src/db/repos/positions.js");
  insertPosition(db, { id: "pos1", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "spot", bin_lower: 0, bin_upper: 10, deploy_amount_sol: 1, deploy_params: {}, deployed_at: 0 });
  const spy = vi.spyOn(claimMod, "claimFees").mockResolvedValue({ success: true, claimed: false } as any);
  const ctx = makeTestContext({ dryRun: true });
  await tools.claim_fees.handler(tc(ctx), { positionAddress: "pos1", poolAddress: "PoolA", skipSwap: true });
  expect(spy).toHaveBeenCalledTimes(1);
  const arg = spy.mock.calls[0][1];
  expect(arg.baseMint).toBe("MintX");
  expect(arg.skipSwap).toBe(true);
  expect(arg.minSwapSol).toBe(getConfig(db).minSwapSol);
  spy.mockRestore();
});
```

- [ ] **Step 2: Run to verify fail**

Run: `npx vitest run test/mcp/tools.test.ts -t "passes baseMint"`
Expected: FAIL — the handler does not yet pass `baseMint`/`skipSwap`/`minSwapSol`.

- [ ] **Step 3: Implement**

In `src/mcp/tools.ts`, in the `claim_fees` tool: add `skipSwap` to the input schema:

```typescript
      inputSchema: { positionAddress: z.string(), poolAddress: z.string().optional(), skipSwap: z.boolean().optional() },
```

In the handler, read the config and pass the new args to `claimFees`. Replace the `claimFees` call and the decision-log block with:

```typescript
          const cfg = getConfig(t.db);
          const res = await claimFees(t.ctx, {
            positionAddress: posId,
            poolAddress: pool,
            baseMint: row?.base_mint,
            skipSwap: a.skipSwap as boolean | undefined,
            minSwapSol: cfg.minSwapSol,
          });
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "claim_fees", pool, position_id: posId,
            summary: res.success ? "claimed" : "claim failed", reason: "",
            metrics: { dryRun: t.ctx.dryRun, success: res.success, autoSwapped: res.autoSwapped ?? false, solReceived: res.solReceived ?? 0 },
          });
```

(`getConfig` is already imported in `tools.ts`. The pre-claim `claimDelta` block and the `incrementClaimedFees` call are unchanged.)

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run test/mcp/tools.test.ts -t "passes baseMint"`
Expected: PASS.

- [ ] **Step 5: Typecheck + full suite + commit**

```bash
npm run typecheck && npm test
git add src/mcp/tools.ts test/mcp/tools.test.ts
git commit -m "feat(claim): claim_fees tool wires baseMint/skipSwap/minSwapSol + swap metrics"
```

---

### Task 4: Full verification

**Files:** none.

- [ ] **Step 1: Typecheck**

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 2: Full suite**

Run: `npm test`
Expected: all tests pass.

- [ ] **Step 3: Build**

Run: `npm run build`
Expected: `tsc → dist/` clean.

---

## Self-Review

**Spec coverage:**
- `minSwapSol` config (default 0.01) + anti-poison → Task 1.
- `claimFees` auto-swap: ClaimArgs/Result fields, delta-measured freed, active-bin valuation, threshold gate, capped-to-delta swap, best-effort, dry-run no-op, baseMint==SOL / no-fee guards → Task 2.
- `claim_fees` tool wiring (`skipSwap` input, pass `baseMint`/`skipSwap`/`minSwapSol`, swap metrics), `claimed_fees_sol` recording unchanged → Task 3.
- Money-safety (capped delta, best-effort, mutex via the tool, dry-run no-op) → Tasks 2 & 3.
- Verification → Task 4.

**Placeholder scan:** No TBD/TODO; every code step shows full code and exact commands.

**Type consistency:** `ClaimArgs` optional fields (`baseMint`/`skipSwap`/`minSwapSol`) defined in Task 2 are passed by name in Task 3. `ClaimResult` (`autoSwapped`/`solReceived`/`swapSkipped`) used in Task 2 tests and Task 3 metrics. `minSwapSol` config (Task 1) consumed by the tool (Task 3). Wallet token field `.amount` matches `close.ts`/the test mocks.
