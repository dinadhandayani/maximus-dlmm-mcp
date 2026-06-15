# Maximus Rule Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the deterministic guardian rule engine — pure functions that, given a position's current state and the runtime config, decide whether to STOP_LOSS / TRAILING_TP / OUT_OF_RANGE-rebalance / LOW_YIELD-close (in fixed priority), plus derive the post-action cooldown.

**Architecture:** Plan 2 of 6. The rule engine is intentionally pure: no DB, no chain, no clock, no I/O. It takes a plain `PositionState` value object + config, returns a `RuleDecision`. This makes the safety-critical exit logic exhaustively unit-testable in isolation. The guardian runtime (Plan 5) is responsible for gathering live state, debouncing, acquiring the mutex, and executing the decision on-chain.

**Tech Stack:** TypeScript, Node ESM, `vitest`. Builds on Plan 1 (config repo lives in `src/db/repos/config.ts`).

This produces independently testable software: the complete exit-rule decision function and the cooldown-derivation function with full unit coverage. No Solana/DLMM SDK involved.

---

## Background: the rules (from the design spec)

Evaluated in this FIXED priority order; the first rule that fires wins, at most one action per evaluation:

1. **STOP_LOSS** — `pnlPct <= slPct` → CLOSE. (`slPct` is negative, e.g. -20.)
2. **TRAILING_TP** — only armed once the position has been in profit (`peakPnlPct > 0`); fires when `peakPnlPct - pnlPct >= trailingDropPct` → CLOSE. The `peakPnlPct > 0` guard prevents trailing-TP from acting as a second, looser stop-loss on a position that was never profitable.
3. **OUT_OF_RANGE** — `!inRange && minutesOutOfRange >= oorWaitMinutes` → REBALANCE (close + redeploy around the new active bin; the rule engine only emits the REBALANCE decision, Plan 5 executes it).
4. **LOW_YIELD** — only after a grace period (`minutesOpen >= lowYieldGraceMinutes`, so fresh positions aren't culled before fees accrue); fires when `feePerTvl24h < lowYieldThreshold` → CLOSE.
5. Otherwise → STAY.

**Cooldown derivation** (applied by the guardian after it executes the action):
- LOW_YIELD close → `lowYieldCooldownMs` cooldown, reason `"low_yield"`.
- OUT_OF_RANGE → only after the 3rd OOR event for the pool (`priorOorEvents + 1 >= 3`) → `repeatOorCooldownMs`, reason `"repeat_oor"`; earlier OOR events impose no cooldown (we keep rebalancing).
- STOP_LOSS / TRAILING_TP → no cooldown.

---

## File Structure

- `src/db/repos/config.ts` — MODIFY: add `lowYieldGraceMinutes` to `RuntimeConfig` + `DEFAULT_CONFIG`.
- `src/guardian/types.ts` — CREATE: `PositionState`, `RuleType`, `ActionType`, `RuleDecision`, `CooldownSpec`, `RuleConfig`.
- `src/guardian/rules.ts` — CREATE: `evaluateRules(state, config)` + `deriveCooldown(rule, ctx, config)`.
- `test/guardian/rules.test.ts` — CREATE: exhaustive unit tests.
- `test/db/repos/config.test.ts` — MODIFY: assert the new default.

---

## Task 1: Add `lowYieldGraceMinutes` to runtime config

**Files:**
- Modify: `src/db/repos/config.ts`
- Modify test: `test/db/repos/config.test.ts`

- [ ] **Step 1: Add a failing test to `test/db/repos/config.test.ts`**

Append this test inside the existing file (keep all existing tests):

```typescript
test("DEFAULT_CONFIG includes lowYieldGraceMinutes and it seeds", () => {
  expect(DEFAULT_CONFIG.lowYieldGraceMinutes).toBe(60);
  seedDefaults(db);
  expect(getConfig(db).lowYieldGraceMinutes).toBe(60);
});
```

- [ ] **Step 2: Run it, confirm it FAILS**

Run: `npx vitest run test/db/repos/config.test.ts`
Expected: FAIL — `lowYieldGraceMinutes` is `undefined` / not a property of `DEFAULT_CONFIG`.

- [ ] **Step 3: Add the field in `src/db/repos/config.ts`**

In the `RuntimeConfig` interface, add after `lowYieldThreshold`:

```typescript
  lowYieldThreshold: number; // min fee/tvl 24h
  lowYieldGraceMinutes: number; // min position age before LOW_YIELD can fire
```

In `DEFAULT_CONFIG`, add after `lowYieldThreshold`:

```typescript
  lowYieldThreshold: 0.05,
  lowYieldGraceMinutes: 60,
```

- [ ] **Step 4: Run tests, confirm PASS**

Run: `npx vitest run test/db/repos/config.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Full verify + commit**

Run: `npm run typecheck && npm test`
Expected: all green.

```bash
git add -A
git commit -m "feat(config): add lowYieldGraceMinutes threshold"
```

---

## Task 2: Guardian types

**Files:**
- Create: `src/guardian/types.ts`

This task has no standalone test (types only); it is verified by `npm run typecheck` and consumed by Task 3's tests. Keep it as its own commit so the type surface is reviewable in isolation.

- [ ] **Step 1: Create `src/guardian/types.ts`**

```typescript
import type { RuntimeConfig } from "../db/repos/config.js";

/** The exit rules, in fixed priority order. */
export type RuleType = "STOP_LOSS" | "TRAILING_TP" | "OUT_OF_RANGE" | "LOW_YIELD";

/** What the guardian should do with a position this tick. */
export type ActionType = "CLOSE" | "REBALANCE" | "STAY";

/**
 * A snapshot of everything the rule engine needs about one open position.
 * Pure value object — no DB rows, no chain handles. The guardian (Plan 5)
 * derives this from the latest snapshot + position row + live reads.
 */
export interface PositionState {
  pnlPct: number;            // current PnL %, can be negative
  peakPnlPct: number;        // highest PnL % observed so far
  inRange: boolean;          // is the active bin within the position's bins
  minutesOutOfRange: number; // consecutive minutes currently out of range (0 if in range)
  feePerTvl24h: number;      // trailing 24h fee yield over TVL
  minutesOpen: number;       // age of the position in minutes
}

/** The subset of runtime config the rule engine reads. */
export type RuleConfig = Pick<
  RuntimeConfig,
  "slPct" | "trailingDropPct" | "oorWaitMinutes" | "lowYieldThreshold" | "lowYieldGraceMinutes"
>;

/** The decision for one position this tick. */
export interface RuleDecision {
  action: ActionType;
  rule: RuleType | null; // null when action is STAY
  reason: string;
  metrics: Record<string, number | boolean>;
}

/** A cooldown to apply to a pool after an action. */
export interface CooldownSpec {
  ms: number;
  reason: string;
}

/** Config subset for cooldown derivation. */
export type CooldownConfig = Pick<RuntimeConfig, "lowYieldCooldownMs" | "repeatOorCooldownMs">;
```

- [ ] **Step 2: Verify it type-checks**

Run: `npm run typecheck`
Expected: clean (no errors).

- [ ] **Step 3: Commit**

```bash
git add -A
git commit -m "feat(guardian): rule-engine value types"
```

---

## Task 3: `evaluateRules` — the exit decision function

**Files:**
- Create: `src/guardian/rules.ts`
- Test: `test/guardian/rules.test.ts`

- [ ] **Step 1: Write the failing test `test/guardian/rules.test.ts`**

```typescript
import { expect, test } from "vitest";
import { evaluateRules } from "../../src/guardian/rules.js";
import type { PositionState, RuleConfig } from "../../src/guardian/types.js";

const cfg: RuleConfig = {
  slPct: -20,
  trailingDropPct: 7,
  oorWaitMinutes: 30,
  lowYieldThreshold: 0.05,
  lowYieldGraceMinutes: 60,
};

// A healthy position that triggers nothing.
const healthy: PositionState = {
  pnlPct: 3,
  peakPnlPct: 5,
  inRange: true,
  minutesOutOfRange: 0,
  feePerTvl24h: 0.2,
  minutesOpen: 120,
};

test("STAY when no rule fires", () => {
  const d = evaluateRules(healthy, cfg);
  expect(d.action).toBe("STAY");
  expect(d.rule).toBeNull();
});

test("STOP_LOSS fires at and below threshold (closes)", () => {
  expect(evaluateRules({ ...healthy, pnlPct: -20 }, cfg).rule).toBe("STOP_LOSS");
  expect(evaluateRules({ ...healthy, pnlPct: -25 }, cfg).action).toBe("CLOSE");
  // just above threshold does not fire stop-loss
  expect(evaluateRules({ ...healthy, pnlPct: -19.9 }, cfg).rule).not.toBe("STOP_LOSS");
});

test("TRAILING_TP fires when drop from a positive peak >= threshold", () => {
  const d = evaluateRules({ ...healthy, peakPnlPct: 15, pnlPct: 8 }, cfg); // drop 7
  expect(d.rule).toBe("TRAILING_TP");
  expect(d.action).toBe("CLOSE");
});

test("TRAILING_TP does NOT fire when peak was never positive", () => {
  // peak 0, current -7 → drop 7 but never in profit → must not trailing-close
  const d = evaluateRules({ ...healthy, peakPnlPct: 0, pnlPct: -7 }, cfg);
  expect(d.rule).not.toBe("TRAILING_TP");
});

test("TRAILING_TP does NOT fire for a small drop", () => {
  const d = evaluateRules({ ...healthy, peakPnlPct: 10, pnlPct: 5 }, cfg); // drop 5 < 7
  expect(d.action).toBe("STAY");
});

test("OUT_OF_RANGE rebalances after the wait elapses", () => {
  const d = evaluateRules({ ...healthy, inRange: false, minutesOutOfRange: 30 }, cfg);
  expect(d.rule).toBe("OUT_OF_RANGE");
  expect(d.action).toBe("REBALANCE");
});

test("OUT_OF_RANGE does NOT fire before the wait elapses", () => {
  const d = evaluateRules({ ...healthy, inRange: false, minutesOutOfRange: 29 }, cfg);
  expect(d.action).toBe("STAY");
});

test("LOW_YIELD closes after grace period when yield below threshold", () => {
  const d = evaluateRules({ ...healthy, feePerTvl24h: 0.01, minutesOpen: 60 }, cfg);
  expect(d.rule).toBe("LOW_YIELD");
  expect(d.action).toBe("CLOSE");
});

test("LOW_YIELD does NOT fire during grace period", () => {
  const d = evaluateRules({ ...healthy, feePerTvl24h: 0.01, minutesOpen: 59 }, cfg);
  expect(d.action).toBe("STAY");
});

test("priority: STOP_LOSS beats TRAILING_TP", () => {
  // pnl -20 (stop-loss) AND big drop from positive peak (trailing)
  const d = evaluateRules({ ...healthy, pnlPct: -20, peakPnlPct: 30 }, cfg);
  expect(d.rule).toBe("STOP_LOSS");
});

test("priority: TRAILING_TP beats OUT_OF_RANGE", () => {
  const d = evaluateRules(
    { ...healthy, peakPnlPct: 20, pnlPct: 10, inRange: false, minutesOutOfRange: 60 },
    cfg,
  );
  expect(d.rule).toBe("TRAILING_TP");
});

test("priority: OUT_OF_RANGE beats LOW_YIELD", () => {
  const d = evaluateRules(
    { ...healthy, inRange: false, minutesOutOfRange: 40, feePerTvl24h: 0.0, minutesOpen: 200 },
    cfg,
  );
  expect(d.rule).toBe("OUT_OF_RANGE");
});

test("decision carries reason and metrics", () => {
  const d = evaluateRules({ ...healthy, pnlPct: -30 }, cfg);
  expect(d.reason.length).toBeGreaterThan(0);
  expect(d.metrics.pnlPct).toBe(-30);
});
```

- [ ] **Step 2: Run it, confirm FAIL (module not found).**

Run: `npx vitest run test/guardian/rules.test.ts`

- [ ] **Step 3: Implement `evaluateRules` in `src/guardian/rules.ts`**

```typescript
import type {
  CooldownConfig,
  CooldownSpec,
  PositionState,
  RuleConfig,
  RuleDecision,
  RuleType,
} from "./types.js";

/**
 * Evaluate the exit rules for one position. Pure: same inputs → same output.
 * Rules are checked in fixed priority order; the first to fire wins.
 */
export function evaluateRules(s: PositionState, c: RuleConfig): RuleDecision {
  // 1. STOP_LOSS — hard floor on loss.
  if (s.pnlPct <= c.slPct) {
    return {
      action: "CLOSE",
      rule: "STOP_LOSS",
      reason: `pnl ${s.pnlPct}% <= stop-loss ${c.slPct}%`,
      metrics: { pnlPct: s.pnlPct, slPct: c.slPct },
    };
  }

  // 2. TRAILING_TP — lock in gains after being in profit.
  const drop = s.peakPnlPct - s.pnlPct;
  if (s.peakPnlPct > 0 && drop >= c.trailingDropPct) {
    return {
      action: "CLOSE",
      rule: "TRAILING_TP",
      reason: `dropped ${drop}% from peak ${s.peakPnlPct}% (>= ${c.trailingDropPct}%)`,
      metrics: { peakPnlPct: s.peakPnlPct, pnlPct: s.pnlPct, drop },
    };
  }

  // 3. OUT_OF_RANGE — re-center once it has stayed out long enough.
  if (!s.inRange && s.minutesOutOfRange >= c.oorWaitMinutes) {
    return {
      action: "REBALANCE",
      rule: "OUT_OF_RANGE",
      reason: `out of range ${s.minutesOutOfRange}min (>= ${c.oorWaitMinutes}min)`,
      metrics: { minutesOutOfRange: s.minutesOutOfRange, oorWaitMinutes: c.oorWaitMinutes },
    };
  }

  // 4. LOW_YIELD — cull unproductive positions, but only after a grace period.
  if (s.minutesOpen >= c.lowYieldGraceMinutes && s.feePerTvl24h < c.lowYieldThreshold) {
    return {
      action: "CLOSE",
      rule: "LOW_YIELD",
      reason: `fee/tvl ${s.feePerTvl24h} < ${c.lowYieldThreshold} after ${s.minutesOpen}min`,
      metrics: { feePerTvl24h: s.feePerTvl24h, lowYieldThreshold: c.lowYieldThreshold },
    };
  }

  return { action: "STAY", rule: null, reason: "all rules pass", metrics: {} };
}
```

- [ ] **Step 4: Run tests, confirm PASS (13 tests).**

Run: `npx vitest run test/guardian/rules.test.ts`

- [ ] **Step 5: Full verify + commit**

Run: `npm run typecheck && npm test`
Expected: all green.

```bash
git add -A
git commit -m "feat(guardian): evaluateRules exit decision engine"
```

---

## Task 4: `deriveCooldown` — post-action cooldown

**Files:**
- Modify: `src/guardian/rules.ts` (add `deriveCooldown`)
- Modify test: `test/guardian/rules.test.ts` (add cooldown tests)

- [ ] **Step 1: Add failing tests to `test/guardian/rules.test.ts`**

Add this import line to the existing import of rules (so it becomes):
```typescript
import { evaluateRules, deriveCooldown } from "../../src/guardian/rules.js";
```

Add a `CooldownConfig` import to the types import line (so it becomes):
```typescript
import type { PositionState, RuleConfig, CooldownConfig } from "../../src/guardian/types.js";
```

Append these tests:
```typescript
const cdCfg: CooldownConfig = {
  lowYieldCooldownMs: 4 * 60 * 60 * 1000,
  repeatOorCooldownMs: 12 * 60 * 60 * 1000,
};

test("LOW_YIELD yields a low_yield cooldown", () => {
  const cd = deriveCooldown("LOW_YIELD", { priorOorEvents: 0 }, cdCfg);
  expect(cd).toEqual({ ms: cdCfg.lowYieldCooldownMs, reason: "low_yield" });
});

test("OUT_OF_RANGE imposes no cooldown for the first two events", () => {
  expect(deriveCooldown("OUT_OF_RANGE", { priorOorEvents: 0 }, cdCfg)).toBeNull();
  expect(deriveCooldown("OUT_OF_RANGE", { priorOorEvents: 1 }, cdCfg)).toBeNull();
});

test("OUT_OF_RANGE imposes repeat_oor cooldown on the third event", () => {
  const cd = deriveCooldown("OUT_OF_RANGE", { priorOorEvents: 2 }, cdCfg);
  expect(cd).toEqual({ ms: cdCfg.repeatOorCooldownMs, reason: "repeat_oor" });
});

test("STOP_LOSS and TRAILING_TP impose no cooldown", () => {
  expect(deriveCooldown("STOP_LOSS", { priorOorEvents: 5 }, cdCfg)).toBeNull();
  expect(deriveCooldown("TRAILING_TP", { priorOorEvents: 5 }, cdCfg)).toBeNull();
});
```

- [ ] **Step 2: Run, confirm the new tests FAIL** (`deriveCooldown` not exported).

Run: `npx vitest run test/guardian/rules.test.ts`

- [ ] **Step 3: Add `deriveCooldown` to `src/guardian/rules.ts`**

Append to the file:
```typescript
/**
 * Derive the cooldown to apply to a pool after the guardian executes `rule`.
 * `priorOorEvents` is how many OUT_OF_RANGE events the pool has already had
 * (this evaluation makes it priorOorEvents + 1). Returns null for no cooldown.
 */
export function deriveCooldown(
  rule: RuleType,
  ctx: { priorOorEvents: number },
  c: CooldownConfig,
): CooldownSpec | null {
  if (rule === "LOW_YIELD") {
    return { ms: c.lowYieldCooldownMs, reason: "low_yield" };
  }
  if (rule === "OUT_OF_RANGE") {
    const totalOor = ctx.priorOorEvents + 1;
    if (totalOor >= 3) {
      return { ms: c.repeatOorCooldownMs, reason: "repeat_oor" };
    }
    return null;
  }
  return null; // STOP_LOSS, TRAILING_TP
}
```

- [ ] **Step 4: Run tests, confirm PASS (17 tests total in the file).**

Run: `npx vitest run test/guardian/rules.test.ts`

- [ ] **Step 5: Full verify + commit**

Run: `npm run typecheck && npm test`
Expected: all green.

```bash
git add -A
git commit -m "feat(guardian): deriveCooldown post-action cooldown logic"
```

---

## Done criteria

- `npm test` green: existing Plan 1 suite + new guardian rule tests.
- `evaluateRules` covers all four rules, the priority ordering, and the two important guards (trailing-TP requires a positive peak; low-yield respects a grace period) — each with an explicit test.
- `deriveCooldown` covers low_yield, the 3rd-OOR repeat_oor threshold, and the no-cooldown rules.
- Rule engine remains pure: no imports from `chain/`, no DB, no clock. State + config in, decision out.
- `lowYieldGraceMinutes` is part of `RuntimeConfig` and seeds with default 60.
```
