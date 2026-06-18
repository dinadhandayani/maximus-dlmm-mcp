# OOR all-SOL → CLOSE-leave

**Date:** 2026-06-18
**Status:** approved

## Problem

When a DLMM position exits its range upward (price pumps through the top), all
base liquidity converts to quote (SOL). The position now holds clean SOL — the
upside was captured and the gain realized. The current `OUT_OF_RANGE` rule is
symmetric: it rebalances regardless of which side the position exited on. For
the all-SOL case this is wrong — rebalancing redeploys at the new, higher price,
forcing a re-buy of a token that just pumped (chasing the local top, re-exposing
to a dump-back).

Re-entry after a pump is a deliberate decision that belongs to the harness
(LLM brain + screening + `entryGate`), not an automatic guardian reflex. The
guardian should take the SOL and leave.

## Decision

Add an asymmetric exit: out-of-range **and** fully quote (all-SOL) → CLOSE and
leave the pool (no redeploy). The all-base and mixed cases keep the existing
REBALANCE behavior.

- **Threshold:** `quoteFrac >= 0.98` (quote value / total position value).
  Hardcoded, no config knob.
- **Cooldown:** none — treat like a normal close. The pool stays free; re-entry
  is the harness's call via `entryGate`. This is automatic because
  `deriveCooldown` only emits cooldowns for `LOW_YIELD` / `OUT_OF_RANGE`.

## Design

### New state field — `quoteFrac`

`PositionState.quoteFrac: number` (0..1), derived in `derivePositionState`
(`src/guardian/state.ts`):

```
quoteFrac = onChain.currentValueSol > 0 ? onChain.quoteAmount / onChain.currentValueSol : 0
```

- base ≈ 0 (pumped out the top) → `quoteFrac → 1`.
- Fail-safe: value ≤ 0 / unresolved → `quoteFrac = 0`, so the new rule does NOT
  fire on broken valuation (never auto-close on garbage data). A NaN that slips
  through is still caught by the existing non-finite guard in `evaluateRules`
  (returns STAY).

### New rule type — `OOR_ALL_QUOTE`

`RuleType` gains `"OOR_ALL_QUOTE"` (`src/guardian/types.ts`).

### Rule placement (`src/guardian/rules.ts`)

Inserted between `TRAILING_TP` and `OUT_OF_RANGE`. Full priority order:

```
STOP_LOSS → TAKE_PROFIT → TRAILING_TP → OOR_ALL_QUOTE → OUT_OF_RANGE → LOW_YIELD
```

```
// OOR_ALL_QUOTE — out of range and fully converted to quote (all-SOL, e.g.
// price pumped through the top). Take the SOL and leave; do NOT rebalance back
// into a just-pumped token. Re-entry is the harness's job.
if (!s.skipOor && !s.inRange && s.minutesOutOfRange >= c.oorWaitMinutes && s.quoteFrac >= 0.98) {
  return { action: "CLOSE", rule: "OOR_ALL_QUOTE", ... };
}
```

The existing `OUT_OF_RANGE` rule is unchanged and catches mixed / all-base
positions (`quoteFrac < 0.98`) → REBALANCE.

STOP_LOSS / TAKE_PROFIT / TRAILING_TP keep priority: a position that is all-SOL
but has also hit its stop/target closes via that rule instead.

### Executor / cooldown — no changes

Action `CLOSE` flows through the existing CLOSE path in `executor.ts` (close +
auto-swap base→SOL, which is a no-op since base ≈ 0; `recordClose(pnl)`; no
redeploy). `deriveCooldown("OOR_ALL_QUOTE", ...)` returns null with no code
change. REBALANCE path untouched.

## Testing (TDD)

- **rules.ts**
  - OOR ≥ wait + `quoteFrac` ≥ 0.98 → `CLOSE` / `OOR_ALL_QUOTE`.
  - OOR ≥ wait + `quoteFrac` < 0.98 → `REBALANCE` / `OUT_OF_RANGE` (unchanged).
  - `quoteFrac` ≥ 0.98 but in range → no fire.
  - `quoteFrac` ≥ 0.98 but OOR < wait → no fire.
  - `skipOor` true → still skipped.
  - hit stop-loss while all-SOL → closes via `STOP_LOSS` (priority preserved).
- **state.ts** — `quoteFrac`: base = 0 → 1; mixed → fraction; `currentValueSol`
  = 0 → 0.
- **deriveCooldown** — `OOR_ALL_QUOTE` → null.

## Scope

Touches `rules.ts`, `state.ts`, `types.ts` + their tests. Executor, cycle, db,
mcp untouched.
