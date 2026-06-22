# Maximus Bid-Ask Flip Lifecycle — Design (Sub-project 3 of 3)

> ⚠️ **ABANDONED (2026-06-22).** The flip lifecycle (`flip.ts`, `deploy_flip`
> tool, managed-position routing) was removed. No flip code ships today; the
> guardian manages any historically-labeled `bid_ask_flip` rows via the standard
> rules (STOP_LOSS / TRAILING_TP / OUT_OF_RANGE / LOW_YIELD). This spec is kept
> for history only — do not implement from it as-is. See
> `docs/strategy-recipes.md` ("Abandoned: bid_ask_flip") and `CLAUDE.md`.

**Date:** 2026-06-16
**Status:** Design (self-driven; user delegated). Final sub-project of the strategy work.

## Context

The last catalog strategy, `bid_ask_flip`, is a managed multi-leg cycle: deploy single-side SOL as bids below the active bin; when price falls through and the SOL has bought the token (position out of range *below*), withdraw and redeploy that token single-side as asks above the active bin; when price rises through and the token has sold back to SOL (out of range *above*), flip again. "DCA-in, withdraw, DCA-out," repeated — the human's description.

This is the only strategy that needs *managed automation* beyond the deterministic SL/TP/OOR rules. The guardian routes flip positions to a dedicated handler.

## Scope

**In scope:**
- `evaluateFlip` — pure: given the leg + range position, decide FLIP_TO_TOKEN / FLIP_TO_SOL / HOLD.
- `executeFlip` — close-without-swap + redeploy the opposite side, toggling leg + incrementing flipCount; at `maxFlips`, close to SOL and stop.
- Guardian routing: managed (`deploy_params.managed === "bid_ask_flip"`) positions take the flip path — **STOP_LOSS still applies** (hard protect); otherwise flip-or-hold. They bypass TRAILING_TP / OUT_OF_RANGE / LOW_YIELD (the flip manages range itself).
- `deploy_flip` MCP tool — deploy the initial SOL bid-leg, tagged managed. Marks `bid_ask_flip` executable.
- Config: `maxFlips`.
- `getWalletBalances` added to `GuardianDeps` (executeFlip needs freed amounts).

**Out of scope:** none — this completes the strategy work.

## Decisions (self-driven)

- **STOP_LOSS overrides the flip.** A flip position that dumps past `slPct` is closed (swap to SOL) and the cycle ends. Hard capital protection wins over the cycle.
- **Conversion detection by range side, not balance ratios.** sol-leg (bids below) is "converted to token" when the active bin has fallen *below* the position's lower bin (`!inRange && activeBin < lowerBin`) — price passed through the whole bid range, so the SOL is now token. token-leg (asks above) is "converted to SOL" when active rises *above* the upper bin (`!inRange && activeBin > upperBin`). This is robust and pure (no balance-threshold guessing).
- **Redeploy uses the freed wallet amount.** After a close-without-swap, read balances: FLIP_TO_TOKEN redeploys the token balance of `base_mint` (asks above the new active); FLIP_TO_SOL redeploys the freed SOL (bids below). The redeploy is reinvesting the same capital — **no `sizingGuard`** (the initial `deploy_flip` was guarded; flips don't add new SOL).
- **`maxFlips` ends the cycle.** When `flipCount >= maxFlips`, instead of flipping, close to SOL (swap) and stop — bounds the automation so it can't churn forever.
- **Span is preserved.** The bin span (`binsBelow` from the initial deploy) is reused for each redeploy leg (token leg uses it as `binsAbove`, sol leg as `binsBelow`).
- **DRY_RUN:** the flip path logs decisions but executes no chain writes / DB leg-state changes (consistent with the rest of the guardian).

## Architecture

```
runGuardianCycle
  └─ for each open position:
       managed flip?  ── no ──▶ existing path: evaluateRules → executeDecision
            │ yes
            ▼
       runFlipPosition(ctx, db, mutex, deps, position, onChain, state, cfg, now):
         1. STOP_LOSS (state.pnlPct <= slPct) → executeDecision CLOSE (ends cycle)
         2. else evaluateFlip({leg, inRange, activeBin, lowerBin, upperBin})
              FLIP_TO_TOKEN / FLIP_TO_SOL  &&  flipCount < maxFlips → executeFlip(...)
              flip needed but flipCount >= maxFlips → close to SOL (end)
              HOLD → nothing
```

## Components

### 1. `src/guardian/flip.ts` — `evaluateFlip` (pure)

```ts
export type FlipLeg = "sol" | "token";
export type FlipAction = "FLIP_TO_TOKEN" | "FLIP_TO_SOL" | "HOLD";
export interface FlipState { leg: FlipLeg; inRange: boolean; activeBin: number; lowerBin: number; upperBin: number; }
export function evaluateFlip(f: FlipState): FlipAction;
```
- sol-leg + `!inRange && activeBin < lowerBin` → `FLIP_TO_TOKEN`
- token-leg + `!inRange && activeBin > upperBin` → `FLIP_TO_SOL`
- else `HOLD`

### 2. `GuardianDeps` (`src/guardian/deps.ts`) — add `getWalletBalances`

Add `getWalletBalances: typeof getWalletBalances` to the interface and `realGuardianDeps()` (import from `chain/balances`). The flip executor reads freed amounts after a close.

### 3. `executeFlip` (`src/guardian/flip.ts`)

`executeFlip(ctx, db, deps, position, action, flipParams, now)` — runs inside the caller's mutex (the cycle already holds it via `executeDecision`'s pattern; here the flip handler acquires the shared mutex). Steps:
1. Close the current leg without swapping (`deps.closePosition({ positionAddress, poolAddress, baseMint, skipSwap: true })`). On failure → log + return (position stays; retried next cycle).
2. `dbClosePosition(position.id)`; read `deps.getWalletBalances(ctx)` and `deps.getActiveBin(ctx, pool)`.
3. Redeploy the opposite side:
   - `FLIP_TO_TOKEN`: `deps.deployPosition({ poolAddress, strategy: "bid_ask", amountSol: 0, amountBase: tokenBalance, binsBelow: 0, binsAbove: span })`. New leg `"token"`.
   - `FLIP_TO_SOL`: `deps.deployPosition({ poolAddress, strategy: "bid_ask", amountSol: freedSol, binsBelow: span, binsAbove: 0 })`. New leg `"sol"`.
4. On redeploy success: `insertPosition` for the new leg with `deploy_params = { managed: "bid_ask_flip", leg, flipCount: flipCount + 1, span, baseMint }`, `strategy: "bid_ask_flip"`, `deploy_amount_sol` carried from the prior position's cost basis (so PnL stays measured against the original capital); `recordDeploy`; append a `"flip"` decision. In DRY_RUN: log only, no DB writes.

### 4. `runFlipPosition` (`src/guardian/flip.ts`)

Routes a managed position: STOP_LOSS via the existing rule (`state.pnlPct <= cfg.slPct` → `executeDecision` with a synthesized CLOSE decision) ends the cycle; else `evaluateFlip` on the leg/range; flip if under `maxFlips`, else close-to-SOL (a CLOSE decision, which swaps). HOLD → nothing. All under `mutex.runExclusive` with a per-position open re-check (mirror `executeDecision`).

### 5. Guardian cycle routing (`src/guardian/cycle.ts`)

For each open position, after deriving state: if `deploy_params.managed === "bid_ask_flip"`, call `runFlipPosition(...)` instead of `evaluateRules`/`executeDecision`. Non-managed positions are unchanged.

### 6. `deploy_flip` MCP tool (`src/mcp/tools.ts`)

Input `{ poolAddress, baseMint, amountSol, binsBelow?, reason? }` (default `binsBelow: 20`). Under the mutex: `sizingGuard` (it deploys SOL — requires `mcap`, so add `mcap` to the schema); `deployPosition({ strategy: "bid_ask", amountSol, binsBelow, binsAbove: 0 })` (SOL bids below). On success + !dryRun: `insertPosition` with `strategy: "bid_ask_flip"`, `deploy_params = { managed: "bid_ask_flip", leg: "sol", flipCount: 0, span: binsBelow, baseMint }`. Append a harness decision. Catalog: `bid_ask_flip.executableNow = true`.

### 7. Config (`src/db/repos/config.ts`)

Add `maxFlips: number` (default `6`) to `RuntimeConfig`/`DEFAULT_CONFIG`.

## Data flow

harness `deploy_flip { pool, baseMint, amountSol: 0.5, mcap, binsBelow: 20 }` → SOL bid-leg → guardian sees managed position each cycle → price drops below range → `FLIP_TO_TOKEN` → close (keep token) + redeploy token asks → price rises above → `FLIP_TO_SOL` → close (keep SOL) + redeploy SOL bids → … until `maxFlips`, then close to SOL. STOP_LOSS interrupts at any point.

## Error handling

- `evaluateFlip` is pure, total (always returns an action).
- `executeFlip`: close failure → logged, position untouched, retried next cycle. Redeploy failure after a successful close → the old position is closed but no new leg; log a `"flip"` decision with `redeploySuccess: false` and the freed amount, leaving capital safe in the wallet (harness/operator can re-enter). No throw escapes (guardian cycle must not crash).
- `runFlipPosition` mirrors `executeDecision`'s per-position open re-check + mutex.

## Testing

- `evaluateFlip`: sol-leg below→FLIP_TO_TOKEN, in-range→HOLD, above→HOLD; token-leg above→FLIP_TO_SOL, below→HOLD; boundary (activeBin == lowerBin → in-range-ish → HOLD).
- `executeFlip`: FLIP_TO_TOKEN closes (skipSwap) + redeploys token-only (amountSol 0, amountBase = token balance) + inserts leg "token" flipCount+1; FLIP_TO_SOL redeploys SOL bids; redeploy-failure leaves no new position; DRY_RUN logs only.
- `runFlipPosition`: STOP_LOSS closes + ends; flip under maxFlips → executeFlip; at maxFlips → close-to-SOL; HOLD → nothing.
- cycle: a managed position routes to the flip path (not evaluateRules); a non-managed position is unchanged.
- `deploy_flip`: deploys SOL bid-leg, tags managed leg "sol" flipCount 0, sizingGuard enforced; catalog `bid_ask_flip.executableNow === true`.
- config: `maxFlips` default 6 seeds.

## Open questions

None blocking. Real-RPC validation of the flip conversion timing (does single-side fully convert exactly at the range boundary?) is part of the live `DRY_RUN=false` smoke test, not unit-testable.
