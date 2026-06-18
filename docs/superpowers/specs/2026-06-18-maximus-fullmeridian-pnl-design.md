# Full-Meridian PnL for Maximus (Hybrid, Exit-Gating)

**Date:** 2026-06-18
**Status:** Approved design — ready for implementation plan
**Reference:** `../meridian/tools/pnl.js`

## Problem

Maximus computes position PnL self-contained in `src/guardian/state.ts`:

```
totalValueSol = currentValueSol + unclaimedFeeSol
pnlPct        = (totalValueSol - deploy_amount_sol) / deploy_amount_sol * 100
```

This omits **realized** value. The position table does not track claimed fees or
withdrawals. When the guardian (or the `claim_fees` MCP tool) claims fees
mid-life, `unclaimedFee` drops to ~0 while `deploy_amount_sol` (cost basis) stays
fixed — so **PnL drops falsely**. Because `pnlPct` gates `STOP_LOSS` and
`TRAILING_TP`, a routine fee claim can trip a false stop-loss exactly when it
should not.

The `../meridian` reference solves this with the full identity:

```
pnlSol = balances + withdraw + claimable + claimed - deposits
```

sourcing deposits/withdrawals/claimed-fees from the Meteora `/pnl` API while
**deliberately ignoring** Meteora's precomputed live pnl pct (stale up to the
deposit-cache TTL → would falsely suppress exits on fast moves).

## Goal

Adopt the full-meridian PnL identity in Maximus while preserving its money-safety
invariants — PAPER mode, fail-safe-on-bad-data, deterministic/testable chain
boundary, one-shared-mutex.

## Decisions (locked)

1. **Source = Hybrid.** Meteora `/pnl` API is the primary source of
   deposits/withdrawals/claimed-fees for **real** positions. PAPER positions
   (`paper-*` ids, absent from Meteora) and any API failure fall back to a
   self-recorded model. Maximus never trusts Meteora's precomputed pct — only its
   deposit/withdraw/fee history totals.
2. **Blast radius = Gate exits (full meridian).** The new `pnlPct` drives the rule
   engine (`STOP_LOSS`, `TRAILING_TP`) directly, recomputed fresh every poll. This
   fixes the false-drop bug but changes exit timing; rule-engine tests must be
   updated.
3. **Denomination = SOL only.** Maximus is SOL-native; the rule engine consumes
   `pnlPct`. No USD path is added.

## Formula

**Real position (Meteora API entry present and `depositsSol > 0`):**

```
pnlSol = currentValueSol + unclaimedFeeSol + withdrawSol + claimedSol - depositsSol
pnlPct = pnlSol / depositsSol * 100
```

- `currentValueSol` — on-chain, from the DLMM SDK (existing
  `OnChainPosition.currentValueSol = quoteAmount + baseAmount * priceInSol`).
- `unclaimedFeeSol` — existing `feeValueSol = unclaimedFeeQuote + unclaimedFeeBase * impliedPrice`.
- `withdrawSol`, `claimedSol`, `depositsSol` — from the Meteora `/pnl` API
  (`allTimeWithdrawals.total.sol`, `allTimeFees.total.sol`, `allTimeDeposits.total.sol`).

**Paper / API failure / `depositsSol <= 0` → self-record fallback:**

```
cost   = deploy_amount_sol
pnlPct = cost > 0 ? (currentValueSol + unclaimedFeeSol + claimed_fees_sol - cost) / cost * 100 : 0
```

Maximus only ever does a **full** close (a closed position leaves the open set and
becomes a `pool_memory` scorecard), so there are no partial withdrawals on an open
position; `withdrawSol` is only meaningful on the API path, and the self-record
path needs no withdrawal term. The single mid-life realized event for an open
position is a fee claim — tracked as `claimed_fees_sol`.

## Components

### 1. `src/chain/depositHistory.ts` (new — anti-corruption boundary)

`fetchDlmmPnlForPool(ctx, pool, wallet) => Promise<Record<addr, MeteoraPnlEntry>>`

- `MeteoraPnlEntry = { depositsSol: number; withdrawalsSol: number; claimedFeesSol: number }`
  extracted from `allTimeDeposits.total.sol`, `allTimeWithdrawals.total.sol`,
  `allTimeFees.total.sol`.
- URL: `https://dlmm.datapi.meteora.ag/positions/{pool}/pnl?user={wallet}&status=open&pageSize=100&page=1`.
- Uses `ctx.fetchImpl` (injectable — tests mock, no network).
- Any non-OK response or throw → `{}` (fail-safe; caller falls back to self-record).
- Response positions keyed by `positionAddress || address || position`.

### 2. Deposit-history cache (sig + TTL invalidation)

Encapsulated behind a new `GuardianDeps.getDepositHistory(ctx, { pool, positionAddrs, wallet }) => Promise<Record<addr, MeteoraPnlEntry | null>>`.

- Per-pool cache entry: `{ at, byPosition, sigByPosition }`.
- Refetch when **either** the TTL lapses (`depositCacheTtlSec`, default 300) **or**
  any position's latest signature changed (`ctx.connection.getSignaturesForAddress(addr, {limit:1})`).
- The cache lives in a closure inside `realGuardianDeps()`, which `daemon.ts`
  calls once and reuses across every cycle — so it persists between ticks yet stays
  injectable and deterministic for tests (a stub `getDepositHistory`, or omitting
  it entirely since the deps method is optional, bypasses the cache). `daemon.ts`
  itself needs no change.
- The method is **optional** on `GuardianDeps` (`getDepositHistory?`), so existing
  test fakes that omit it still compile; the cycle guards on its presence and
  `derivePositionState` defaults `realized` to `null`.

### 3. Self-record: claimed-fee tracking

- New column `claimed_fees_sol REAL NOT NULL DEFAULT 0` on `positions`
  (`src/db/schema.ts`), plus an idempotent migration for existing DBs
  (`ALTER TABLE positions ADD COLUMN claimed_fees_sol REAL NOT NULL DEFAULT 0`
  guarded by a column-exists check).
- `incrementClaimedFees(db, id, sol)` in `src/db/repos/positions.ts`; insert sets
  the column to 0 by default.
- The claim **delta** is recorded in the MCP `claim_fees` tool only. The guardian
  rule engine has no standalone CLAIM action (only STAY/CLOSE/REBALANCE), and a
  CLOSE removes the position from the open set, so the sole mid-life realized event
  on an open position is a harness-driven `claim_fees`. The delta is computed
  **before** the claim from the live on-chain unclaimed fees:
  `delta = unclaimedFeeQuote + unclaimedFeeBase * impliedPriceSol`. Recorded only
  when the claim succeeds, `persistsState(ctx)` is true, and the id is not a
  `paper-*` position (paper value is owned by the simulator, which has no on-chain
  fee state to read). Real-position accuracy is primarily carried by the API path's
  `claimedSol`; `claimed_fees_sol` is the live-mode fallback when the API is down.

### 4. `derivePositionState` (`src/guardian/state.ts`)

- New parameter `realized: MeteoraPnlEntry | null`.
- Branch: if `realized && realized.depositsSol > 0` → API formula; otherwise →
  self-record fallback (using `position.claimed_fees_sol`).
- Output interface to the rule engine is unchanged (`PositionState.pnlPct`,
  `peakPnlPct`, …) — so `evaluateRules` consumes the new value transparently.

### 5. `runGuardianCycle` (`src/guardian/cycle.ts`)

- Before the per-position loop: group open positions by pool, **excluding**
  `paper-*` ids, and batch `deps.getDepositHistory` per pool → build
  `realizedById: Map<positionId, MeteoraPnlEntry | null>`.
- In the loop: pass `realizedById.get(position.id) ?? null` into
  `derivePositionState`. Paper positions resolve to `null` → self-record path.
- The existing price-unresolved skip
  (`oc.baseAmount > 0 && unresolvedPools.has(position.pool)` → `continue`) is
  **kept unchanged** — it must run before any PnL is derived.

### 6. Config

- Add `depositCacheTtlSec: number` (default 300) to `RuntimeConfig`
  (`src/db/repos/config.ts`) with its default.
- Per-key type validation for `depositCacheTtlSec` in the `update_config` MCP tool
  (anti-poison, consistent with existing numeric keys).

## Error handling / fail-safe

- API non-OK or throw → `{}` → position resolves to `null` realized → self-record
  fallback (which always has `deploy_amount_sol` as a floor). **Not** a
  suspicious-skip: a real position with a missing API entry still gets a valid
  self-record PnL.
- `depositsSol <= 0` on the API path → treat as no usable deposit history →
  self-record fallback (avoids divide-by-zero / inflated pct).
- Bad-data price (unresolved active bin, `baseAmount > 0`) → existing cycle skip is
  preserved; no PnL is derived for that position this tick.
- Chain reads (`getSignaturesForAddress`, `getActiveBin`) throw → caught, treated
  as cache-miss / unresolved; the guardian loop never crashes.
- All signing stays under the one shared mutex; this change touches **reads** and a
  DB column write on claim only.

## Testing

All tests inject `ChainContext` / `GuardianDeps` mocks — no network, no signing.

- `depositHistory.ts`: parses `allTime*` totals; non-OK and throw both → `{}`;
  positions keyed across `positionAddress`/`address`/`position`.
- Cache: refetch on TTL lapse; refetch on signature change; serve from cache when
  fresh and sigs match.
- `derivePositionState`:
  - API path formula with deposits/withdraw/claimed.
  - Self-record fallback when `realized == null`.
  - `depositsSol <= 0` → fallback.
  - **Regression:** a fee claim no longer drops PnL (claimed-fee folding) on both
    API and self paths — the original false-stop-loss bug stays fixed.
- Claim recording: guardian executor claim and MCP `claim_fees` both increment
  `claimed_fees_sol` by the pre-claim unclaimed delta; PAPER records, pure dry-run
  does not.
- `cycle.ts`: `paper-*` positions are excluded from the API batch and use the
  self-record path; `realizedById` is threaded into `derivePositionState`.
- Rule engine: updated expectations for exit timing under the new `pnlPct`.

## Files touched

- **New:** `src/chain/depositHistory.ts`
- `src/chain/types.ts` — `MeteoraPnlEntry`
- `src/db/schema.ts` — `claimed_fees_sol` column + migration
- `src/db/repos/positions.ts` — default insert + `incrementClaimedFees`
- `src/guardian/state.ts` — `realized` param + dual formula
- `src/guardian/deps.ts` — `getDepositHistory` + cache impl
- `src/guardian/cycle.ts` — batch fetch + thread realized
- `src/mcp/tools.ts` — record claimed-fee delta in `claim_fees`; validate `depositCacheTtlSec`
- `src/db/repos/config.ts` — `depositCacheTtlSec` interface field + default
- `src/guardian/deps.ts` — `getDepositHistory` (cache lives here; `daemon.ts` unchanged)

## Out of scope (YAGNI)

- USD-denominated PnL.
- Partial-withdrawal tracking (Maximus has no partial close).
- Backfilling `claimed_fees_sol` for positions opened before the migration (they
  start at 0; the API path covers real positions regardless).
- Using Meteora's precomputed pct as a gate (kept out by design; an optional logged
  diagnostic diff could be added later but is not part of this work).
