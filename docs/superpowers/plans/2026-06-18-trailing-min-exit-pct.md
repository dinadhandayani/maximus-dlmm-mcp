# trailingMinExitPct Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `trailingMinExitPct` runtime-config floor (default 0) so TRAILING_TP only closes while the position's PnL is at or above the floor — below it, STOP_LOSS is the sole governor.

**Architecture:** One numeric config key threaded through `RuntimeConfig` → the `RuleConfig` Pick → one extra conjunct in the TRAILING_TP condition of the pure `evaluateRules` function. No chain/db/migration changes; the field is a config value with a default.

**Tech Stack:** TypeScript / Node ESM, better-sqlite3, vitest.

## Global Constraints

- ESM: relative imports use the `.js` extension even from `.ts` sources.
- `evaluateRules` is a pure function — same inputs → same output; no side effects.
- Rule priority order is fixed and unchanged: STOP_LOSS (1) → TAKE_PROFIT (2) → TRAILING_TP (3) → OUT_OF_RANGE (4) → LOW_YIELD (5) → STAY. The new gate only further restricts TRAILING_TP; it never reorders rules.
- The floor uses a `>=` boundary: at `trailingMinExitPct = 0`, a trailing exit may occur at exactly break-even but never at a loss.
- Default `trailingMinExitPct = 0`. This deliberately changes default behavior (trailing no longer realizes a loss). A large-negative value (e.g. −100) restores the legacy pure drop-from-peak behavior.
- `update_config` validates numeric keys generically against `DEFAULT_CONFIG`, so the new key needs NO change to `src/mcp/tools.ts`.
- Tests must inject config literals (no network/db needed for rule tests).
- Task ends green: `npm run typecheck` and `npm test` pass before commit.

---

### Task 1: trailingMinExitPct profit floor on TRAILING_TP

**Files:**
- Modify: `src/db/repos/config.ts` (`RuntimeConfig` interface + `DEFAULT_CONFIG`)
- Modify: `src/guardian/types.ts` (`RuleConfig` Pick list, lines 30-39)
- Modify: `src/guardian/rules.ts` (TRAILING_TP condition, lines 55-67)
- Test: `test/guardian/rules.test.ts` (new trailing-floor tests + update the `cfg` literal)
- Test: `test/db/repos/config.test.ts` (default test)
- Test: `test/mcp/tools.test.ts` (anti-poison test)

**Interfaces:**
- Produces: `RuntimeConfig.trailingMinExitPct: number` (default `0`); included in the `RuleConfig` Pick; consumed by `evaluateRules` as `c.trailingMinExitPct`.

- [ ] **Step 1: Write the failing tests**

In `test/guardian/rules.test.ts`, add `trailingMinExitPct: 0` to the existing `cfg` literal so it matches the widened `RuleConfig` type. The `cfg` block becomes:

```typescript
const cfg: RuleConfig = {
  slPct: -20,
  takeProfitPct: 0, // disabled by default
  trailingDropPct: 7,
  trailingActivationPct: 0, // arm trailing at any positive peak (legacy behavior)
  trailingMinExitPct: 0, // never realize a loss via trailing
  oorWaitMinutes: 30,
  lowYieldThreshold: 0.05,
  lowYieldGraceMinutes: 60,
};
```

Then append these tests at the end of the file:

```typescript
test("TRAILING_TP does not fire below the profit floor (default 0)", () => {
  // peak +6, now -5: drop 11 >= 3, but pnl -5 < floor 0 -> no trailing close
  const c = { ...cfg, trailingDropPct: 3, trailingMinExitPct: 0 };
  const d = evaluateRules({ ...healthy, peakPnlPct: 6, pnlPct: -5 }, c);
  expect(d.rule).not.toBe("TRAILING_TP");
  expect(d.action).toBe("STAY"); // slPct -20 not breached; nothing else fires
});

test("TRAILING_TP fires when still at or above the profit floor", () => {
  // peak +6, now +2: drop 4 >= 3, pnl +2 >= floor 0 -> close
  const c = { ...cfg, trailingDropPct: 3, trailingMinExitPct: 0 };
  const d = evaluateRules({ ...healthy, peakPnlPct: 6, pnlPct: 2 }, c);
  expect(d.rule).toBe("TRAILING_TP");
  expect(d.action).toBe("CLOSE");
});

test("trailingMinExitPct uses a >= boundary", () => {
  const c = { ...cfg, trailingDropPct: 3, trailingMinExitPct: 1 };
  expect(evaluateRules({ ...healthy, peakPnlPct: 6, pnlPct: 1 }, c).rule).toBe("TRAILING_TP"); // exactly floor -> fires
  expect(evaluateRules({ ...healthy, peakPnlPct: 6, pnlPct: 0.5 }, c).rule).not.toBe("TRAILING_TP"); // below floor -> no
});

test("negative trailingMinExitPct restores pure drop-from-peak (legacy)", () => {
  const c = { ...cfg, trailingDropPct: 3, trailingMinExitPct: -100 };
  const d = evaluateRules({ ...healthy, peakPnlPct: 6, pnlPct: -5 }, c);
  expect(d.rule).toBe("TRAILING_TP");
});
```

In `test/db/repos/config.test.ts`, append:

```typescript
test("trailingMinExitPct defaults to 0", () => {
  seedDefaults(db);
  expect(getConfig(db).trailingMinExitPct).toBe(0);
});
```

In `test/mcp/tools.test.ts`, append (uses the file's existing `makeTestContext`, `tc`, global `tools`):

```typescript
test("update_config rejects a non-numeric trailingMinExitPct (anti-poison)", async () => {
  const ctx = makeTestContext();
  const r = await tools.update_config.handler(tc(ctx), { key: "trailingMinExitPct", value: "abc" });
  expect((r as { success: boolean }).success).toBe(false);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run test/guardian/rules.test.ts test/db/repos/config.test.ts test/mcp/tools.test.ts`
Expected: FAIL. Specifically "TRAILING_TP does not fire below the profit floor" fails (current code closes via TRAILING_TP at −5 because there is no floor gate), and the config default / anti-poison tests fail (key absent from `DEFAULT_CONFIG`). The vitest runtime ignores the unused-type-field on the `cfg` literal, so the suite runs.

- [ ] **Step 3: Add the config key**

In `src/db/repos/config.ts`, add to the `RuntimeConfig` interface immediately after `trailingActivationPct`:

```typescript
  trailingActivationPct: number; // trailing arms only after peak >= this (0 = any positive peak)
  trailingMinExitPct: number; // trailing only closes while pnl >= this (0 = never realize a loss; negative = legacy pure drop)
```

And in `DEFAULT_CONFIG`, immediately after the `trailingActivationPct` default:

```typescript
  trailingActivationPct: 0, // arm trailing at any positive peak (legacy behavior)
  trailingMinExitPct: 0, // never realize a loss via trailing
```

- [ ] **Step 4: Expose the key to the rule engine**

In `src/guardian/types.ts`, add `"trailingMinExitPct"` to the `RuleConfig` Pick list (after `"trailingActivationPct"`):

```typescript
export type RuleConfig = Pick<
  RuntimeConfig,
  | "slPct"
  | "takeProfitPct"
  | "trailingDropPct"
  | "trailingActivationPct"
  | "trailingMinExitPct"
  | "oorWaitMinutes"
  | "lowYieldThreshold"
  | "lowYieldGraceMinutes"
>;
```

- [ ] **Step 5: Add the floor gate to TRAILING_TP**

In `src/guardian/rules.ts`, change the TRAILING_TP condition (the `if` at lines 56-60) to add the floor conjunct:

```typescript
  // 3. TRAILING_TP — lock in gains after being in profit. Arms only once the
  // peak has reached trailingActivationPct (and is positive); below that a tiny
  // early peak can't trigger a premature trailing close. The trailingMinExitPct
  // floor blocks a trailing exit while pnl is below it (default 0 = never close
  // at a loss; STOP_LOSS governs below the floor).
  const drop = s.peakPnlPct - s.pnlPct;
  if (
    s.peakPnlPct > 0 &&
    s.peakPnlPct >= c.trailingActivationPct &&
    drop >= c.trailingDropPct &&
    s.pnlPct >= c.trailingMinExitPct
  ) {
    return {
      action: "CLOSE",
      rule: "TRAILING_TP",
      reason: `dropped ${drop}% from peak ${s.peakPnlPct}% (>= ${c.trailingDropPct}%)`,
      metrics: { peakPnlPct: s.peakPnlPct, pnlPct: s.pnlPct, drop },
    };
  }
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx vitest run test/guardian/rules.test.ts test/db/repos/config.test.ts test/mcp/tools.test.ts`
Expected: PASS (all new tests green; existing trailing tests still pass — their PnL values are positive, ≥ the default floor of 0).

- [ ] **Step 7: Typecheck, full suite, commit**

Run: `npm run typecheck`
Expected: clean (the `cfg` literal now matches the widened `RuleConfig`).

Run: `npm test`
Expected: all tests pass.

```bash
git add src/db/repos/config.ts src/guardian/types.ts src/guardian/rules.ts test/guardian/rules.test.ts test/db/repos/config.test.ts test/mcp/tools.test.ts
git commit -m "feat(guardian): trailingMinExitPct profit floor on trailing TP (default 0)"
```

---

## Self-Review

**Spec coverage:**
- New gate `pnlPct >= trailingMinExitPct` on TRAILING_TP → Step 5.
- Config key + default 0 → Step 3.
- `RuleConfig` Pick includes the key → Step 4.
- No `tools.ts` change (generic anti-poison) → confirmed; Step 1's anti-poison test verifies the auto-coverage.
- `>=` boundary, default-behavior change, legacy via negative floor → tests in Step 1.
- Priority unchanged, STOP_LOSS still the loss floor → existing priority tests untouched; "does not fire below floor" asserts STAY (STOP_LOSS not breached at −5).

**Placeholder scan:** No TBD/TODO; every step shows full code and exact commands.

**Type consistency:** `trailingMinExitPct: number` is defined identically in `RuntimeConfig` (Step 3), the `RuleConfig` Pick (Step 4), the `cfg` test literal (Step 1), and consumed as `c.trailingMinExitPct` (Step 5). The widened `RuleConfig` is satisfied by the updated `cfg` literal — the only `RuleConfig` object literal in the test suite.
