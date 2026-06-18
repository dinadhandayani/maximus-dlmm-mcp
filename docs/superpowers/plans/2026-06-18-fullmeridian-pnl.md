# Full-Meridian PnL Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Compute position PnL with the full-meridian identity (current value + unclaimed fees + withdrawals + claimed fees − deposits), sourced from the Meteora `/pnl` API for real positions with a self-recorded fallback, gating the guardian's exit rules.

**Architecture:** A new anti-corruption module (`chain/depositHistory.ts`) fetches Meteora deposit/withdraw/claimed-fee history. The guardian cycle batch-fetches it per pool (cached, signature+TTL invalidated, in a closure inside `realGuardianDeps`) and threads a `realized` value into `derivePositionState`, which picks the API formula when deposits are known and a self-recorded formula (using a new `claimed_fees_sol` column) otherwise. The new `pnlPct` drives `STOP_LOSS`/`TRAILING_TP` unchanged downstream.

**Tech Stack:** TypeScript / Node ESM, better-sqlite3, vitest. Solana web3.js, `@meteora-ag/dlmm` SDK (mocked in tests via `ChainContext`).

## Global Constraints

- ESM imports use the `.js` extension on relative paths, even from `.ts` sources.
- No test signs a real transaction or hits the network — inject `ChainContext` / `GuardianDeps` fakes (`test/helpers/chain.ts`).
- Money-safety invariants hold: one shared mutex serializes signing; `DRY_RUN` fail-safe; `persistsState(ctx) = !ctx.dryRun || ctx.paper` gates all DB writes; bad/missing price must never fabricate a loss; chain ops return `{ success:false, error }` on throw and never crash the loop.
- Denomination is SOL only; no USD path.
- Each task ends green: `npm run typecheck` and `npm test` pass before commit.
- The guardian rule engine has only STAY/CLOSE/REBALANCE actions — no standalone CLAIM. The sole mid-life realized event on an open position is the MCP `claim_fees` tool.

---

### Task 1: Meteora deposit-history fetch

**Files:**
- Modify: `src/chain/types.ts` (add `MeteoraPnlEntry`)
- Create: `src/chain/depositHistory.ts`
- Test: `test/chain/depositHistory.test.ts`

**Interfaces:**
- Produces: `interface MeteoraPnlEntry { depositsSol: number; withdrawalsSol: number; claimedFeesSol: number }`
- Produces: `fetchDlmmPnlForPool(ctx: ChainContext, pool: string, wallet: string): Promise<Record<string, MeteoraPnlEntry>>`

- [ ] **Step 1: Add the type**

In `src/chain/types.ts`, append:

```typescript
/** Per-position all-time history from the Meteora /pnl API, SOL-denominated. */
export interface MeteoraPnlEntry {
  depositsSol: number;
  withdrawalsSol: number;
  claimedFeesSol: number;
}
```

- [ ] **Step 2: Write the failing test**

Create `test/chain/depositHistory.test.ts`:

```typescript
import { describe, it, expect } from "vitest";
import { fetchDlmmPnlForPool } from "../../src/chain/depositHistory.js";
import type { ChainContext } from "../../src/chain/context.js";

function ctxWith(fetchImpl: typeof fetch): ChainContext {
  return { fetchImpl } as unknown as ChainContext;
}

const POOL = "PoolAddr111";
const WALLET = "Wallet111";

describe("fetchDlmmPnlForPool", () => {
  it("parses allTime totals keyed by position address", async () => {
    const body = {
      positions: [
        {
          positionAddress: "Pos1",
          allTimeDeposits: { total: { sol: 2.5 } },
          allTimeWithdrawals: { total: { sol: 0.4 } },
          allTimeFees: { total: { sol: 0.1 } },
        },
      ],
    };
    const ctx = ctxWith((async () =>
      new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch);
    const out = await fetchDlmmPnlForPool(ctx, POOL, WALLET);
    expect(out.Pos1).toEqual({ depositsSol: 2.5, withdrawalsSol: 0.4, claimedFeesSol: 0.1 });
  });

  it("returns {} on non-OK response", async () => {
    const ctx = ctxWith((async () =>
      new Response("nope", { status: 500 })) as unknown as typeof fetch);
    expect(await fetchDlmmPnlForPool(ctx, POOL, WALLET)).toEqual({});
  });

  it("returns {} when fetch throws", async () => {
    const ctx = ctxWith((async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch);
    expect(await fetchDlmmPnlForPool(ctx, POOL, WALLET)).toEqual({});
  });

  it("defaults missing totals to 0 and falls back through address keys", async () => {
    const body = { data: [{ position: "Pos2", allTimeDeposits: { total: { sol: 1 } } }] };
    const ctx = ctxWith((async () =>
      new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch);
    const out = await fetchDlmmPnlForPool(ctx, POOL, WALLET);
    expect(out.Pos2).toEqual({ depositsSol: 1, withdrawalsSol: 0, claimedFeesSol: 0 });
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run test/chain/depositHistory.test.ts`
Expected: FAIL — cannot find module `../../src/chain/depositHistory.js`.

- [ ] **Step 4: Implement**

Create `src/chain/depositHistory.ts`:

```typescript
import type { ChainContext } from "./context.js";
import type { MeteoraPnlEntry } from "./types.js";

const METEORA_PNL_BASE = "https://dlmm.datapi.meteora.ag/positions";

function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Fetch per-position all-time deposit/withdraw/claimed-fee history (SOL) from the
 * Meteora /pnl API. Anti-corruption boundary: any non-OK response or throw yields
 * {} so callers fall back to the self-recorded model. Meteora's own precomputed
 * pnl pct is intentionally ignored (stale → would falsely suppress exits).
 */
export async function fetchDlmmPnlForPool(
  ctx: ChainContext,
  pool: string,
  wallet: string,
): Promise<Record<string, MeteoraPnlEntry>> {
  const url = `${METEORA_PNL_BASE}/${pool}/pnl?user=${wallet}&status=open&pageSize=100&page=1`;
  try {
    const res = await ctx.fetchImpl(url);
    if (!res.ok) return {};
    const data = (await res.json()) as { positions?: unknown[]; data?: unknown[] };
    const positions = data.positions ?? data.data ?? [];
    const out: Record<string, MeteoraPnlEntry> = {};
    for (const raw of positions as Record<string, any>[]) {
      const addr = (raw.positionAddress ?? raw.address ?? raw.position) as string | undefined;
      if (!addr) continue;
      out[addr] = {
        depositsSol: num(raw.allTimeDeposits?.total?.sol),
        withdrawalsSol: num(raw.allTimeWithdrawals?.total?.sol),
        claimedFeesSol: num(raw.allTimeFees?.total?.sol),
      };
    }
    return out;
  } catch {
    return {};
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run test/chain/depositHistory.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 6: Typecheck + commit**

```bash
npm run typecheck
git add src/chain/types.ts src/chain/depositHistory.ts test/chain/depositHistory.test.ts
git commit -m "feat(pnl): Meteora /pnl deposit-history fetch (fail-safe boundary)"
```

---

### Task 2: `claimed_fees_sol` column + repo

**Files:**
- Modify: `src/db/schema.ts` (CREATE column + idempotent migration)
- Modify: `src/db/types.ts` (`PositionRow.claimed_fees_sol`)
- Modify: `src/db/repos/positions.ts` (add `incrementClaimedFees`)
- Test: `test/db/positions.test.ts` (create or extend)

**Interfaces:**
- Produces: `PositionRow.claimed_fees_sol: number`
- Produces: `incrementClaimedFees(db: Database, id: string, sol: number): void`
- Consumes: `applySchema`, `insertPosition` (existing)

- [ ] **Step 1: Write the failing test**

Create `test/db/positions.test.ts` (if it exists, append the `describe` block):

```typescript
import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { applySchema } from "../../src/db/schema.js";
import { insertPosition, getPosition, incrementClaimedFees } from "../../src/db/repos/positions.js";

function freshDb() {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

function insert(db: ReturnType<typeof freshDb>) {
  insertPosition(db, {
    id: "p1", pool: "pool1", base_mint: "B", quote_mint: "Q", strategy: "s",
    bin_lower: 0, bin_upper: 10, deploy_amount_sol: 1, deploy_params: {}, deployed_at: 0,
  });
}

describe("claimed_fees_sol", () => {
  it("defaults to 0 on insert", () => {
    const db = freshDb();
    insert(db);
    expect(getPosition(db, "p1")!.claimed_fees_sol).toBe(0);
  });

  it("accumulates via incrementClaimedFees", () => {
    const db = freshDb();
    insert(db);
    incrementClaimedFees(db, "p1", 0.3);
    incrementClaimedFees(db, "p1", 0.2);
    expect(getPosition(db, "p1")!.claimed_fees_sol).toBeCloseTo(0.5, 9);
  });

  it("migration adds the column to a pre-existing positions table", () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE positions (
      id TEXT PRIMARY KEY, pool TEXT NOT NULL, base_mint TEXT NOT NULL, quote_mint TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', strategy TEXT NOT NULL, bin_lower INTEGER NOT NULL,
      bin_upper INTEGER NOT NULL, deploy_amount_sol REAL NOT NULL, deploy_params TEXT NOT NULL DEFAULT '{}',
      peak_pnl_pct REAL NOT NULL DEFAULT 0, deployed_at INTEGER NOT NULL, closed_at INTEGER);`);
    applySchema(db); // must not throw; must add the column
    const cols = (db.prepare("PRAGMA table_info(positions)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("claimed_fees_sol");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/db/positions.test.ts`
Expected: FAIL — `incrementClaimedFees` is not exported / column missing.

- [ ] **Step 3: Add the column to the CREATE TABLE**

In `src/db/schema.ts`, inside the `positions` CREATE TABLE, add the column after `peak_pnl_pct`:

```sql
  peak_pnl_pct REAL NOT NULL DEFAULT 0,
  claimed_fees_sol REAL NOT NULL DEFAULT 0,
  deployed_at INTEGER NOT NULL,
```

- [ ] **Step 4: Add the idempotent migration**

In `src/db/schema.ts`, replace `applySchema` with:

```typescript
export function applySchema(db: Database): void {
  db.exec(SCHEMA_SQL);
  migratePositionsClaimedFees(db);
}

/** Add claimed_fees_sol to positions tables created before this column existed.
 *  Idempotent: only ALTERs when the column is absent. */
function migratePositionsClaimedFees(db: Database): void {
  const cols = db.prepare("PRAGMA table_info(positions)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "claimed_fees_sol")) {
    db.exec("ALTER TABLE positions ADD COLUMN claimed_fees_sol REAL NOT NULL DEFAULT 0");
  }
}
```

- [ ] **Step 5: Extend the row type and repo**

In `src/db/types.ts`, add to `PositionRow` after `peak_pnl_pct`:

```typescript
  peak_pnl_pct: number;
  claimed_fees_sol: number;
```

In `src/db/repos/positions.ts`, add after `updatePeakPnl`:

```typescript
export function incrementClaimedFees(db: Database, id: string, sol: number): void {
  db.prepare(
    "UPDATE positions SET claimed_fees_sol = claimed_fees_sol + ? WHERE id = ?",
  ).run(sol, id);
}
```

(The explicit-column `insertPosition` omits `claimed_fees_sol`, so the `DEFAULT 0` applies — no insert change needed.)

- [ ] **Step 6: Run test to verify it passes**

Run: `npx vitest run test/db/positions.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 7: Typecheck + commit**

```bash
npm run typecheck
git add src/db/schema.ts src/db/types.ts src/db/repos/positions.ts test/db/positions.test.ts
git commit -m "feat(pnl): claimed_fees_sol column + migration + incrementClaimedFees"
```

---

### Task 3: `derivePositionState` dual formula + fee helpers

**Files:**
- Modify: `src/guardian/state.ts`
- Test: `test/guardian/state.test.ts`

**Interfaces:**
- Produces: `impliedPriceSol(oc: OnChainPosition): number`
- Produces: `unclaimedFeeSol(oc: OnChainPosition): number`
- Produces: `derivePositionState(position, onChain, feePerTvl24h, snapshotsNewestFirst, now, realized?: MeteoraPnlEntry | null): PositionState` — `realized` defaults to `null`.
- Consumes: `MeteoraPnlEntry` (Task 1), `PositionRow.claimed_fees_sol` (Task 2)

- [ ] **Step 1: Write the failing test**

Append to `test/guardian/state.test.ts` (reuse its existing `posRow`/`onchain` helpers — they already exist in the file):

```typescript
import type { MeteoraPnlEntry } from "../../src/chain/types.js";
import { impliedPriceSol, unclaimedFeeSol } from "../../src/guardian/state.js";

describe("realized PnL", () => {
  const realized = (o: Partial<MeteoraPnlEntry>): MeteoraPnlEntry => ({
    depositsSol: 0, withdrawalsSol: 0, claimedFeesSol: 0, ...o,
  });

  it("API path: pnl = value + unclaimed + withdraw + claimed - deposits, over deposits", () => {
    const oc = onchain({ currentValueSol: 1.0, quoteAmount: 1.0, baseAmount: 0, unclaimedFeeQuote: 0.05 });
    const r = realized({ depositsSol: 1.0, withdrawalsSol: 0, claimedFeesSol: 0.2 });
    // (1.0 + 0.05 + 0 + 0.2 - 1.0) / 1.0 * 100 = 25
    const s = derivePositionState(posRow({ deploy_amount_sol: 1, claimed_fees_sol: 0 }), oc, 0.1, [], 0, r);
    expect(s.pnlPct).toBeCloseTo(25, 6);
  });

  it("self path (realized null): folds claimed_fees_sol so a claim does not drop PnL", () => {
    // After claiming 0.2 SOL of fees: unclaimed drops to 0, claimed_fees_sol = 0.2.
    const oc = onchain({ currentValueSol: 1.0, quoteAmount: 1.0, baseAmount: 0, unclaimedFeeQuote: 0 });
    const s = derivePositionState(posRow({ deploy_amount_sol: 1, claimed_fees_sol: 0.2 }), oc, 0.1, [], 0, null);
    // (1.0 + 0 + 0.2 - 1.0) / 1.0 * 100 = 20
    expect(s.pnlPct).toBeCloseTo(20, 6);
  });

  it("deposits<=0 falls back to the self path", () => {
    const oc = onchain({ currentValueSol: 1.1, quoteAmount: 1.1, baseAmount: 0, unclaimedFeeQuote: 0 });
    const r = realized({ depositsSol: 0, claimedFeesSol: 99 }); // bogus API data, deposits missing
    const s = derivePositionState(posRow({ deploy_amount_sol: 1, claimed_fees_sol: 0 }), oc, 0.1, [], 0, r);
    expect(s.pnlPct).toBeCloseTo(10, 6); // (1.1 - 1)/1*100, ignores the bogus claimed
  });

  it("unclaimedFeeSol values base fees via implied price", () => {
    const oc = onchain({ currentValueSol: 2.0, quoteAmount: 1.0, baseAmount: 10, unclaimedFeeBase: 2, unclaimedFeeQuote: 0.1 });
    expect(impliedPriceSol(oc)).toBeCloseTo(0.1, 9); // (2.0 - 1.0)/10
    expect(unclaimedFeeSol(oc)).toBeCloseTo(0.1 + 2 * 0.1, 9); // 0.3
  });
});
```

Note: if the existing `posRow` helper builds a literal without `claimed_fees_sol`, add `claimed_fees_sol: 0` to its defaults so the type is satisfied.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/guardian/state.test.ts`
Expected: FAIL — `impliedPriceSol` / `unclaimedFeeSol` not exported; `realized` arg unused.

- [ ] **Step 3: Implement helpers + dual formula**

In `src/guardian/state.ts`, add the import and helpers, and rewrite the PnL block of `derivePositionState`.

Add imports at the top:

```typescript
import type { MeteoraPnlEntry } from "../chain/types.js";
```

Add the exported helpers (e.g. above `derivePositionState`):

```typescript
/** SOL price of the base token implied by on-chain value (0 if no base held). */
export function impliedPriceSol(oc: OnChainPosition): number {
  return oc.baseAmount > 0 ? (oc.currentValueSol - oc.quoteAmount) / oc.baseAmount : 0;
}

/** SOL value of unclaimed fees (quote + base valued at the implied price). */
export function unclaimedFeeSol(oc: OnChainPosition): number {
  return oc.unclaimedFeeQuote + oc.unclaimedFeeBase * impliedPriceSol(oc);
}
```

Change the signature and PnL computation. Replace:

```typescript
  now: number,
): PositionState {
```

with:

```typescript
  now: number,
  realized: MeteoraPnlEntry | null = null,
): PositionState {
```

Replace the three lines:

```typescript
  const impliedPrice = onChain.baseAmount > 0 ? (onChain.currentValueSol - onChain.quoteAmount) / onChain.baseAmount : 0;
  const feeValueSol = onChain.unclaimedFeeQuote + onChain.unclaimedFeeBase * impliedPrice;
  const totalValueSol = onChain.currentValueSol + feeValueSol;
  const cost = position.deploy_amount_sol;
  const pnlPct = cost > 0 ? ((totalValueSol - cost) / cost) * 100 : 0;
```

with:

```typescript
  const feeValueSol = unclaimedFeeSol(onChain);
  let pnlPct: number;
  if (realized && realized.depositsSol > 0) {
    // Full-meridian identity from Meteora /pnl history (real positions).
    const pnlSol =
      onChain.currentValueSol + feeValueSol + realized.withdrawalsSol + realized.claimedFeesSol - realized.depositsSol;
    pnlPct = (pnlSol / realized.depositsSol) * 100;
  } else {
    // Self-recorded fallback (paper, API down, or no deposit history): the cost
    // basis is what we recorded at deploy; fold claimed fees so a mid-life claim
    // does not fabricate a loss.
    const cost = position.deploy_amount_sol;
    pnlPct = cost > 0 ? ((onChain.currentValueSol + feeValueSol + position.claimed_fees_sol - cost) / cost) * 100 : 0;
  }
```

Confirm `OnChainPosition` is imported in `state.ts` (it already imports it for the `onChain` param type).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/guardian/state.test.ts`
Expected: PASS (new tests + existing tests still green — the 5-arg calls use the `null` default).

- [ ] **Step 5: Typecheck + commit**

```bash
npm run typecheck
git add src/guardian/state.ts test/guardian/state.test.ts
git commit -m "feat(pnl): dual derivePositionState formula (API realized vs self-record)"
```

---

### Task 4: Record claimed-fee delta in MCP `claim_fees`

**Files:**
- Modify: `src/mcp/tools.ts` (the `claim_fees` handler)
- Test: `test/mcp/tools.test.ts` (append)

**Interfaces:**
- Consumes: `unclaimedFeeSol` (Task 3), `incrementClaimedFees` (Task 2), `getOnChainPositions`, `getActiveBin`, `persistsState`, `PAPER_PREFIX`.

- [ ] **Step 1: Write the failing test**

Append to `test/mcp/tools.test.ts` a test that drives the `claim_fees` handler in live mode and asserts the column increments by the pre-claim unclaimed value. Match the file's existing tool-context construction helper (e.g. `makeCtx`/`buildTools`); the shape below shows intent — adapt the harness setup to the file's existing pattern:

```typescript
import { incrementClaimedFees as _ic } from "../../src/db/repos/positions.js"; // ensure import path resolves
import { getPosition, insertPosition } from "../../src/db/repos/positions.js";

it("claim_fees records the pre-claim unclaimed delta into claimed_fees_sol (live)", async () => {
  // Arrange a live (non-dry, non-paper) tool context with stubbed chain reads.
  const { tools, db, ctx } = makeToolHarness({ dryRun: false, paper: false });
  insertPosition(db, {
    id: "pos1", pool: "pool1", base_mint: "B", quote_mint: "Q", strategy: "s",
    bin_lower: 0, bin_upper: 10, deploy_amount_sol: 1, deploy_params: {}, deployed_at: 0,
  });
  // Stub the chain reads used to value the unclaimed fees before claiming.
  ctx.__stub.activeBinPrice = 0.1;
  ctx.__stub.onChain = [{
    position: "pos1", pool: "pool1", baseMint: "B", lowerBin: 0, upperBin: 10, activeBin: 5,
    inRange: true, baseAmount: 10, quoteAmount: 1, unclaimedFeeBase: 2, unclaimedFeeQuote: 0.1,
    currentValueSol: 2,
  }];
  ctx.__stub.claimResult = { success: true, claimed: true, txs: ["sig"] };

  await tools.claim_fees.handler({ ctx, db, mutex }, { positionAddress: "pos1", poolAddress: "pool1" });

  // unclaimedFeeSol = 0.1 + 2 * ((2 - 1)/10) = 0.1 + 0.2 = 0.3
  expect(getPosition(db, "pos1")!.claimed_fees_sol).toBeCloseTo(0.3, 6);
});

it("claim_fees records nothing in pure dry-run", async () => {
  const { tools, db, ctx } = makeToolHarness({ dryRun: true, paper: false });
  insertPosition(db, {
    id: "pos2", pool: "pool1", base_mint: "B", quote_mint: "Q", strategy: "s",
    bin_lower: 0, bin_upper: 10, deploy_amount_sol: 1, deploy_params: {}, deployed_at: 0,
  });
  await tools.claim_fees.handler({ ctx, db, mutex }, { positionAddress: "pos2", poolAddress: "pool1" });
  expect(getPosition(db, "pos2")!.claimed_fees_sol).toBe(0);
});
```

If `test/mcp/tools.test.ts` has no reusable harness factory, build the tool context the same way the file's existing `claim_fees`/`close_position` tests do (they already construct `ctx`, `db`, `mutex`, and call `claimFees` via an injected/mocked SDK). The key assertions are: live mode → `claimed_fees_sol == unclaimedFeeSol(onChain)`; dry-run → stays 0.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/mcp/tools.test.ts -t "claim_fees records"`
Expected: FAIL — handler does not yet write `claimed_fees_sol`.

- [ ] **Step 3: Implement the handler change**

In `src/mcp/tools.ts`, ensure these imports exist at the top (add the missing ones):

```typescript
import { getOnChainPositions } from "../chain/positions.js";
import { getActiveBin } from "../chain/activeBin.js";
import { unclaimedFeeSol } from "../guardian/state.js";
import { incrementClaimedFees } from "../db/repos/positions.js";
import { persistsState } from "../chain/context.js";
import { PAPER_PREFIX } from "../guardian/paper.js";
```

(`getPosition`, `claimFees`, `appendDecision` are already imported.)

Replace the `claim_fees` handler body with:

```typescript
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          const posId = a.positionAddress as string;
          const row = getPosition(t.db, posId);
          const pool = (a.poolAddress as string) ?? row?.pool;
          if (!pool) return { success: false, error: "unknown pool; pass poolAddress" };

          // Value the unclaimed fees BEFORE claiming, so the self-record fallback
          // can fold them and a claim never fabricates a loss. Real positions
          // only (paper has no on-chain fee state; pure dry-run records nothing).
          let claimDelta = 0;
          if (persistsState(t.ctx) && !posId.startsWith(PAPER_PREFIX)) {
            try {
              const ocs = await getOnChainPositions(t.ctx, {
                priceResolver: async () => {
                  try {
                    const bin = await getActiveBin(t.ctx, pool);
                    return bin.price > 0 ? bin.price : 0;
                  } catch {
                    return 0;
                  }
                },
              });
              const oc = ocs.find((p) => p.position === posId);
              if (oc) claimDelta = unclaimedFeeSol(oc);
            } catch {
              claimDelta = 0;
            }
          }

          const res = await claimFees(t.ctx, { positionAddress: posId, poolAddress: pool });
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "claim_fees", pool, position_id: posId,
            summary: res.success ? "claimed" : "claim failed", reason: "", metrics: { dryRun: t.ctx.dryRun, success: res.success },
          });
          if (res.success && res.claimed !== false && persistsState(t.ctx) && claimDelta > 0) {
            incrementClaimedFees(t.db, posId, claimDelta);
          }
          return res;
        }),
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/mcp/tools.test.ts -t "claim_fees records"`
Expected: PASS (both tests).

- [ ] **Step 5: Typecheck + full MCP suite + commit**

```bash
npm run typecheck
npx vitest run test/mcp/tools.test.ts
git add src/mcp/tools.ts test/mcp/tools.test.ts
git commit -m "feat(pnl): claim_fees records pre-claim unclaimed delta to claimed_fees_sol"
```

---

### Task 5: `depositCacheTtlSec` config

**Files:**
- Modify: `src/db/repos/config.ts` (interface + default)
- Test: `test/db/config.test.ts` or `test/mcp/tools.test.ts` (whichever holds config tests)

**Interfaces:**
- Produces: `RuntimeConfig.depositCacheTtlSec: number` (default `300`)
- Note: `update_config` validates generically against `DEFAULT_CONFIG`, so the numeric anti-poison check applies automatically — no `tools.ts` change.

- [ ] **Step 1: Write the failing test**

Add to the existing config/update_config test file:

```typescript
it("depositCacheTtlSec defaults to 300", () => {
  const db = freshDb(); // uses applySchema + seedDefaults as the file already does
  expect(getConfig(db).depositCacheTtlSec).toBe(300);
});

it("update_config rejects a non-numeric depositCacheTtlSec (anti-poison)", async () => {
  const { tools, db, ctx, mutex } = makeToolHarness({});
  const r = await tools.update_config.handler({ ctx, db, mutex }, { key: "depositCacheTtlSec", value: "abc" });
  expect((r as { success: boolean }).success).toBe(false);
});
```

(Adapt `freshDb`/`makeToolHarness` to the file's existing helpers.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run -t "depositCacheTtlSec"`
Expected: FAIL — key undefined / `unknown config key`.

- [ ] **Step 3: Implement**

In `src/db/repos/config.ts`, add to the `RuntimeConfig` interface (near `guardianIntervalMs`):

```typescript
  guardianIntervalMs: number;
  depositCacheTtlSec: number; // Meteora /pnl deposit-history cache TTL (seconds)
```

And to `DEFAULT_CONFIG` (near `guardianIntervalMs`):

```typescript
  guardianIntervalMs: 90 * 1000,
  depositCacheTtlSec: 300,
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run -t "depositCacheTtlSec"`
Expected: PASS (both tests).

- [ ] **Step 5: Typecheck + commit**

```bash
npm run typecheck
git add src/db/repos/config.ts test/
git commit -m "feat(pnl): depositCacheTtlSec runtime config (default 300s)"
```

---

### Task 6: `getDepositHistory` deps method + sig/TTL cache

**Files:**
- Modify: `src/guardian/deps.ts`
- Test: `test/guardian/deps.test.ts`

**Interfaces:**
- Produces: `interface DepositHistoryArgs { pool: string; positionAddrs: string[]; wallet: string; ttlMs: number; now: number }`
- Produces (optional on `GuardianDeps`): `getDepositHistory?: (ctx: ChainContext, args: DepositHistoryArgs) => Promise<Record<string, MeteoraPnlEntry | null>>`
- Consumes: `fetchDlmmPnlForPool` (Task 1), `ctx.connection.getSignaturesForAddress`, `PublicKey` (re-exported from `chain/context.js`).

- [ ] **Step 1: Write the failing test**

Create `test/guardian/deps.test.ts` (or append if it exists):

```typescript
import { describe, it, expect, vi } from "vitest";
import { realGuardianDeps } from "../../src/guardian/deps.js";
import type { ChainContext } from "../../src/chain/context.js";

function makeCtx(fetchBody: unknown, sig: string) {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify(fetchBody), { status: 200 }));
  const getSignaturesForAddress = vi.fn(async () => [{ signature: sig }]);
  const ctx = { fetchImpl, connection: { getSignaturesForAddress } } as unknown as ChainContext;
  return { ctx, fetchImpl, getSignaturesForAddress };
}

const body = { positions: [{ positionAddress: "Pos1", allTimeDeposits: { total: { sol: 2 } } }] };

describe("getDepositHistory cache", () => {
  it("returns parsed entries keyed by position, null for unknown", async () => {
    const deps = realGuardianDeps();
    const { ctx } = makeCtx(body, "sigA");
    const out = await deps.getDepositHistory!(ctx, {
      pool: "pool1", positionAddrs: ["Pos1", "PosX"], wallet: "W", ttlMs: 300000, now: 0,
    });
    expect(out.Pos1?.depositsSol).toBe(2);
    expect(out.PosX).toBeNull();
  });

  it("serves from cache when fresh and signatures match (no refetch)", async () => {
    const deps = realGuardianDeps();
    const { ctx, fetchImpl } = makeCtx(body, "sigA");
    await deps.getDepositHistory!(ctx, { pool: "pool1", positionAddrs: ["Pos1"], wallet: "W", ttlMs: 300000, now: 0 });
    await deps.getDepositHistory!(ctx, { pool: "pool1", positionAddrs: ["Pos1"], wallet: "W", ttlMs: 300000, now: 1000 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refetches when the TTL lapses", async () => {
    const deps = realGuardianDeps();
    const { ctx, fetchImpl } = makeCtx(body, "sigA");
    await deps.getDepositHistory!(ctx, { pool: "pool1", positionAddrs: ["Pos1"], wallet: "W", ttlMs: 300000, now: 0 });
    await deps.getDepositHistory!(ctx, { pool: "pool1", positionAddrs: ["Pos1"], wallet: "W", ttlMs: 300000, now: 400000 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("refetches when a position signature changes", async () => {
    const deps = realGuardianDeps();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
    let sig = "sigA";
    const getSignaturesForAddress = vi.fn(async () => [{ signature: sig }]);
    const ctx = { fetchImpl, connection: { getSignaturesForAddress } } as unknown as ChainContext;
    await deps.getDepositHistory!(ctx, { pool: "pool1", positionAddrs: ["Pos1"], wallet: "W", ttlMs: 300000, now: 0 });
    sig = "sigB";
    await deps.getDepositHistory!(ctx, { pool: "pool1", positionAddrs: ["Pos1"], wallet: "W", ttlMs: 300000, now: 100 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/guardian/deps.test.ts`
Expected: FAIL — `getDepositHistory` undefined.

- [ ] **Step 3: Implement**

In `src/guardian/deps.ts`, add imports:

```typescript
import type { ChainContext } from "../chain/context.js";
import { PublicKey } from "../chain/context.js";
import type { MeteoraPnlEntry } from "../chain/types.js";
import { fetchDlmmPnlForPool } from "../chain/depositHistory.js";
```

Add the args type and extend the interface:

```typescript
export interface DepositHistoryArgs {
  pool: string;
  positionAddrs: string[];
  wallet: string;
  ttlMs: number;
  now: number;
}
```

Add to `GuardianDeps` (after `getWalletBalances`):

```typescript
  getWalletBalances: typeof getWalletBalances;
  getDepositHistory?: (
    ctx: ChainContext,
    args: DepositHistoryArgs,
  ) => Promise<Record<string, MeteoraPnlEntry | null>>;
```

Replace `realGuardianDeps` with a version that owns the per-pool cache:

```typescript
export function realGuardianDeps(): GuardianDeps {
  const cache = new Map<
    string,
    { at: number; byPosition: Record<string, MeteoraPnlEntry>; sigByPosition: Record<string, string | null> }
  >();

  const getDepositHistory = async (
    ctx: ChainContext,
    { pool, positionAddrs, wallet, ttlMs, now }: DepositHistoryArgs,
  ): Promise<Record<string, MeteoraPnlEntry | null>> => {
    const sigByPosition: Record<string, string | null> = {};
    await Promise.all(
      positionAddrs.map(async (addr) => {
        try {
          const sigs = await ctx.connection.getSignaturesForAddress(new PublicKey(addr), { limit: 1 });
          sigByPosition[addr] = sigs?.[0]?.signature ?? null;
        } catch {
          sigByPosition[addr] = null;
        }
      }),
    );

    const cached = cache.get(pool);
    const ageOk = cached !== undefined && now - cached.at < ttlMs;
    const sigsMatch = cached !== undefined && positionAddrs.every((a) => cached.sigByPosition[a] === sigByPosition[a]);

    let byPosition: Record<string, MeteoraPnlEntry>;
    if (ageOk && sigsMatch && cached) {
      byPosition = cached.byPosition;
    } else {
      byPosition = await fetchDlmmPnlForPool(ctx, pool, wallet);
      cache.set(pool, { at: now, byPosition, sigByPosition });
    }

    const out: Record<string, MeteoraPnlEntry | null> = {};
    for (const addr of positionAddrs) out[addr] = byPosition[addr] ?? null;
    return out;
  };

  return {
    getOnChainPositions, getActiveBin, getPoolFeePerTvl24h, closePosition, deployPosition, getWalletBalances,
    getDepositHistory,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/guardian/deps.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Typecheck + commit**

```bash
npm run typecheck
git add src/guardian/deps.ts test/guardian/deps.test.ts
git commit -m "feat(pnl): getDepositHistory deps method with sig+TTL cache"
```

---

### Task 7: Thread realized PnL through the guardian cycle

**Files:**
- Modify: `src/guardian/cycle.ts`
- Test: `test/guardian/cycle.test.ts`

**Interfaces:**
- Consumes: `deps.getDepositHistory` (Task 6), `derivePositionState(..., realized)` (Task 3), `PAPER_PREFIX`, `cfg.depositCacheTtlSec` (Task 5), `MeteoraPnlEntry`.

- [ ] **Step 1: Write the failing test**

Append to `test/guardian/cycle.test.ts` (reuse the file's existing fake-deps + in-memory DB helpers). Two assertions: (a) a real position's `realized` is fetched and threaded; (b) a `paper-` position is excluded from the deposit fetch and uses the self path.

```typescript
it("threads Meteora realized history into a real position's PnL", async () => {
  const { db, ctx, deps } = makeCycleHarness();
  // One open real position, deploy 1 SOL.
  seedOpenPosition(db, { id: "real1", pool: "pool1", deploy_amount_sol: 1 });
  deps.getOnChainPositions = async () => [oc({ position: "real1", pool: "pool1", currentValueSol: 1, quoteAmount: 1, baseAmount: 0, unclaimedFeeQuote: 0 })];
  deps.getActiveBin = async () => ({ price: 0.0001, binId: 1 } as any);
  const getDepositHistory = vi.fn(async () => ({ real1: { depositsSol: 1, withdrawalsSol: 0, claimedFeesSol: 0.5 } }));
  deps.getDepositHistory = getDepositHistory;

  await runGuardianCycle(ctx, db, mutex, deps, 1000);

  expect(getDepositHistory).toHaveBeenCalledOnce();
  // snapshot pnl = (1 + 0 + 0 + 0.5 - 1)/1*100 = 50
  const snap = latestSnapshot(db, "real1");
  expect(snap.pnl_pct).toBeCloseTo(50, 6);
});

it("excludes paper- positions from the deposit fetch (self path)", async () => {
  const { db, ctx, deps } = makeCycleHarness();
  seedOpenPosition(db, { id: "paper-abc", pool: "pool1", deploy_amount_sol: 1 });
  deps.getOnChainPositions = async () => [oc({ position: "paper-abc", pool: "pool1", currentValueSol: 1.2, quoteAmount: 1.2, baseAmount: 0, unclaimedFeeQuote: 0 })];
  const getDepositHistory = vi.fn(async () => ({}));
  deps.getDepositHistory = getDepositHistory;

  await runGuardianCycle(ctx, db, mutex, deps, 1000);

  expect(getDepositHistory).not.toHaveBeenCalled();
  expect(latestSnapshot(db, "paper-abc").pnl_pct).toBeCloseTo(20, 6); // (1.2-1)/1*100
});
```

Adapt `makeCycleHarness`/`seedOpenPosition`/`oc`/`latestSnapshot` to the file's existing helpers (the cycle test already constructs `ctx`, `mutex`, fake `deps`, and seeds positions/snapshots).

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/guardian/cycle.test.ts`
Expected: FAIL — `getDepositHistory` never called / paper position fetched / pnl uses old formula.

- [ ] **Step 3: Implement**

In `src/guardian/cycle.ts`, add imports:

```typescript
import { PAPER_PREFIX } from "./paper.js";
import type { MeteoraPnlEntry } from "../chain/types.js";
```

After `const byId = new Map(...)` and before the `for (const position of open)` loop, build the realized map:

```typescript
  // Batch-fetch Meteora deposit/withdraw/claimed-fee history per pool for REAL
  // positions only (paper-* have no on-chain history). Failure → null → each
  // position falls back to its self-recorded cost basis (fail-safe).
  const realizedById = new Map<string, MeteoraPnlEntry | null>();
  if (deps.getDepositHistory) {
    const ttlMs = (cfg.depositCacheTtlSec ?? 300) * 1000;
    const realByPool = new Map<string, string[]>();
    for (const position of open) {
      if (position.id.startsWith(PAPER_PREFIX)) continue;
      const list = realByPool.get(position.pool) ?? [];
      list.push(position.id);
      realByPool.set(position.pool, list);
    }
    await Promise.all(
      [...realByPool.entries()].map(async ([pool, addrs]) => {
        try {
          const data = await deps.getDepositHistory!(ctx, {
            pool, positionAddrs: addrs, wallet: ctx.walletAddress, ttlMs, now,
          });
          for (const addr of addrs) realizedById.set(addr, data[addr] ?? null);
        } catch {
          for (const addr of addrs) realizedById.set(addr, null);
        }
      }),
    );
  }
```

Change the `derivePositionState` call in the loop from:

```typescript
    const state = derivePositionState(position, oc, feePerTvl24h, snaps, now);
```

to:

```typescript
    const state = derivePositionState(position, oc, feePerTvl24h, snaps, now, realizedById.get(position.id) ?? null);
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/guardian/cycle.test.ts`
Expected: PASS (both new tests + existing cycle tests still green — fakes without `getDepositHistory` skip the block; flip path unchanged).

- [ ] **Step 5: Typecheck + commit**

```bash
npm run typecheck
git add src/guardian/cycle.ts test/guardian/cycle.test.ts
git commit -m "feat(pnl): thread Meteora realized history into guardian cycle PnL"
```

---

### Task 8: Full verification

**Files:** none (verification only)

- [ ] **Step 1: Typecheck (src + test)**

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 2: Full test suite**

Run: `npm test`
Expected: all tests pass (the ~218 existing + the new ones). If any pre-existing integration test fed real on-chain values through `derivePositionState` and now sees a changed `pnlPct`, update its expectation to the new formula — do not weaken an assertion to make it pass.

- [ ] **Step 3: Build**

Run: `npm run build`
Expected: `tsc → dist/` clean.

- [ ] **Step 4: Final commit (if any test fixtures changed in Step 2)**

```bash
git add -A
git commit -m "test(pnl): align fixtures with full-meridian PnL"
```

---

## Self-Review

**Spec coverage:**
- Hybrid source (API + self fallback) → Tasks 1, 3, 6, 7.
- Gate exits (new pnlPct drives rules) → Task 3 (unchanged `PositionState` interface) + Task 7 (cycle wiring); rules consume it transparently.
- SOL-only denomination → Task 1/3 use `*.total.sol` and SOL math throughout.
- `depositHistory.ts` fetch + fail-safe `{}` → Task 1.
- Sig + TTL cache in `realGuardianDeps` closure, optional deps method → Task 6.
- `claimed_fees_sol` column + migration + `incrementClaimedFees` → Task 2.
- Claim delta recorded in MCP `claim_fees` only, before claim, `persistsState` + non-paper guard → Task 4.
- `depositCacheTtlSec` config + auto anti-poison validation → Task 5.
- Cycle excludes `paper-*`, threads realized, keeps price-unresolved skip → Task 7 (skip line untouched).
- Fail-safe (API fail/deposits≤0 → self floor; bad price → existing skip) → Tasks 1, 3, 7.

**Placeholder scan:** No TBD/TODO; every code step shows full code. Test-harness adaptation notes name the exact existing helpers to reuse and the exact assertions required.

**Type consistency:** `MeteoraPnlEntry` (`depositsSol`/`withdrawalsSol`/`claimedFeesSol`) is defined in Task 1 and consumed identically in Tasks 3, 6, 7. `getDepositHistory` signature matches between Task 6 (definition) and Task 7 (call). `derivePositionState`'s optional `realized` (Task 3) matches the cycle call (Task 7). `incrementClaimedFees` / `unclaimedFeeSol` names match across Tasks 2/3/4.
