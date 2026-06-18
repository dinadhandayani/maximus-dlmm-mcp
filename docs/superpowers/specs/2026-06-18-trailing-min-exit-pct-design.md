# trailingMinExitPct — Profit Floor on Trailing TP

**Date:** 2026-06-18
**Status:** Approved design — ready for implementation plan

## Problem

TRAILING_TP currently fires purely on drop-from-peak, regardless of the
position's current PnL sign (`src/guardian/rules.ts:55-67`):

```
drop = peakPnlPct - pnlPct
fires if: peakPnlPct > 0 && peakPnlPct >= trailingActivationPct && drop >= trailingDropPct
```

So a position that peaks at +6% and falls to −5% closes via TRAILING_TP at a
**loss** (drop = 11% ≥ 3%). Two problems with that:

1. TRAILING_TP is meant to lock in *gains*, but here it realizes a loss — it is
   acting as a slower, second stop-loss.
2. No room for a bounce-back: a sharp wick below break-even triggers an exit even
   if price would have recovered.

## Goal

Let the operator gate TRAILING_TP so it only closes while the position is still at
or above a profit floor. Below that floor, STOP_LOSS is the sole governor
(recovery room). Default the floor to break-even (`0`) so trailing never realizes
a loss.

## Decision

Add one runtime-config knob, `trailingMinExitPct` (default `0`), and one extra
conjunct to the TRAILING_TP condition: `pnlPct >= trailingMinExitPct`.

**This changes default behavior.** With the default `0`, the +6%→−5% scenario no
longer trailing-closes; it rides down until STOP_LOSS (`slPct`, default −20%).
This is the intended new default. To restore the old "pure drop" behavior, set
`trailingMinExitPct` to a large negative number (e.g. −100).

## Behavior

New TRAILING_TP gate (`src/guardian/rules.ts`, rule #3, priority unchanged):

```
const drop = peakPnlPct - pnlPct;
fires if:
  peakPnlPct > 0
  && peakPnlPct >= trailingActivationPct
  && drop >= trailingDropPct
  && pnlPct >= trailingMinExitPct       // NEW
```

- `>=` boundary on the floor: at `trailingMinExitPct = 0`, a trailing exit may
  occur at exactly break-even but never at a loss.
- `trailingActivationPct` (arming gate, keyed off *peak*) and `trailingMinExitPct`
  (exit gate, keyed off *current pnl*) are independent — both must hold.

Knob semantics:
- `0` (default) → trailing never realizes a loss.
- `> 0` → lock in at least that much profit on a trailing exit.
- very negative (e.g. `−100`) → effectively disables the floor; pure drop-from-peak
  (legacy behavior).

## Priority interaction (unchanged order)

STOP_LOSS (1) → TAKE_PROFIT (2) → TRAILING_TP (3, now gated) → OUT_OF_RANGE (4) →
LOW_YIELD (5) → STAY. When the new floor blocks a trailing exit, evaluation falls
through to the remaining rules; STOP_LOSS still catches anything below `slPct`.
The non-finite-state guard at the top of `evaluateRules` is untouched.

## Components

- `src/db/repos/config.ts`: add `trailingMinExitPct: number` to the
  `RuntimeConfig` interface (near `trailingActivationPct`) and `trailingMinExitPct: 0`
  to `DEFAULT_CONFIG`. Numeric, so the existing generic anti-poison validation in
  the `update_config` MCP tool covers it — no `tools.ts` change.
- `src/guardian/types.ts`: add `"trailingMinExitPct"` to the `RuleConfig`
  `Pick<RuntimeConfig, …>` list, so `evaluateRules` receives it.
- `src/guardian/rules.ts`: add the `&& s.pnlPct >= c.trailingMinExitPct` conjunct
  to the TRAILING_TP condition. (Optionally surface `trailingMinExitPct` in the
  decision `metrics` for observability; not required.)

## Error handling / fail-safe

No new external calls or state. The non-finite guard in `evaluateRules` already
returns a safe `STAY` (`invalid:true`) before any rule runs, so a NaN/Infinity
`trailingMinExitPct` cannot silently mis-gate — it surfaces as invalid. STOP_LOSS
remains the unconditional floor for losses below `slPct`.

## Testing (`test/guardian/rules.test.ts` + config test)

- Peak +6%, now −5%, floor `0` → TRAILING_TP does NOT fire (falls through; with
  default slPct −20 the result is STAY).
- Peak +6%, now +2%, drop 4 ≥ 3, floor `0` → TRAILING_TP fires (+2 ≥ 0).
- Floor `+1`, now exactly +1%, drop ≥ trailingDropPct → fires (`>=` boundary).
- Floor `+1`, now +0.5% → does NOT fire.
- Floor `−100` (legacy), peak +6%, now −5% → TRAILING_TP fires (pure drop).
- STOP_LOSS still wins when pnl ≤ slPct regardless of the floor (priority intact).
- Config: `getConfig` returns `trailingMinExitPct === 0` by default; `update_config`
  rejects a non-numeric value for the key (anti-poison).

## Out of scope (YAGNI)

- Per-strategy floors.
- Trailing a *ratcheting* stop level (this is a static profit floor, not a moving
  stop).
- Any change to `trailingActivationPct`, `trailingDropPct`, or rule priority.
