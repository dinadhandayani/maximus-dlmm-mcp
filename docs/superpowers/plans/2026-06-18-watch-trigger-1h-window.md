# Watchlist Trigger — Configurable Short Window Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the watchlist re-entry volume trigger use a configurable short window (default 1h) so a pool's wake-up is detected within the hour, while the entry-economics gate stays on 24h.

**Architecture:** `check_watch` performs two independent fetches — a short-window volume for the trigger (new `getPoolVolume`) and the existing 24h metrics for `entryGate`. A new `triggerTimeframe` config selects the window; a new `minEntryVol1hUsd` config is the default trigger threshold; the stored threshold column is renamed window-agnostic.

**Tech Stack:** TypeScript / Node ESM, better-sqlite3, vitest.

## Global Constraints

- ESM: relative imports use the `.js` extension even from `.ts` sources.
- No test hits the network or signs anything — inject `ChainContext` with a fake `fetchImpl` (`test/helpers/chain.ts`).
- Fail-safe polarity is preserved: a missing/NaN trigger volume → NOT triggered (never a false entry); economics fetch failure → `entry = null` → not deploy-ready. The two fetches fail independently and never crash the handler.
- The entry-economics gate (`entryGate`) keeps using 24h volume / TVL / fee-per-day — unchanged.
- `triggerTimeframe` default `"1h"`; `minEntryVol1hUsd` default `5000`.
- DB column `watchlist.trigger_vol24h_usd` is renamed to `trigger_vol_usd` (window-agnostic) via an idempotent migration; the migration renames only — it does not rescale stored values.
- Each task ends green: `npm run typecheck` and `npm test` pass before commit.

---

### Task 1: `getPoolVolume` short-window fetch

**Files:**
- Modify: `src/screening/feeMetrics.ts`
- Test: `test/screening/feeMetrics.test.ts`

**Interfaces:**
- Produces: `getPoolVolume(ctx: ChainContext, poolAddress: string, timeframe: string): Promise<number | null>`

- [ ] **Step 1: Write the failing test**

Append to `test/screening/feeMetrics.test.ts` (it already imports from `../../src/screening/feeMetrics.js` and has a `ctxWith`/fetch-mock helper — reuse the file's existing mock style; the snippet below shows the intent and the exact assertions):

```typescript
import { getPoolVolume } from "../../src/screening/feeMetrics.js";

function fetchCtx(body: unknown, ok = true) {
  const fetchImpl = (async () => ({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as Response) as unknown as typeof fetch;
  return { fetchImpl } as unknown as import("../../src/chain/context.js").ChainContext;
}

test("getPoolVolume returns row.volume for the requested timeframe", async () => {
  const captured: string[] = [];
  const fetchImpl = (async (url: unknown) => {
    captured.push(String(url));
    return { ok: true, status: 200, json: async () => ({ data: [{ volume: 12_345 }] }) } as unknown as Response;
  }) as unknown as typeof fetch;
  const ctx = { fetchImpl } as unknown as import("../../src/chain/context.js").ChainContext;
  expect(await getPoolVolume(ctx, "PoolA", "1h")).toBe(12_345);
  expect(captured[0]).toContain("timeframe=1h");
  expect(captured[0]).toContain("pool_address=PoolA");
});

test("getPoolVolume is null on non-OK, missing, or non-finite volume", async () => {
  expect(await getPoolVolume(fetchCtx({ data: [{ volume: 1 }] }, false), "PoolA", "1h")).toBeNull();
  expect(await getPoolVolume(fetchCtx({ data: [] }), "PoolA", "1h")).toBeNull();
  expect(await getPoolVolume(fetchCtx({ data: [{ volume: "x" }] }), "PoolA", "1h")).toBeNull();
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run test/screening/feeMetrics.test.ts`
Expected: FAIL — `getPoolVolume` is not exported.

- [ ] **Step 3: Implement**

In `src/screening/feeMetrics.ts`, add (after `getPoolMetrics24h`):

```typescript
/**
 * The pool's traded volume (USD) over a single Meteora timeframe window (e.g.
 * "1h", "30m", "24h). Used by the watchlist re-entry trigger to detect a wake-up
 * faster than the 24h number can. Returns null on any error / missing / non-finite
 * volume (caller treats null as not-triggered — fail-safe).
 */
export async function getPoolVolume(
  ctx: ChainContext,
  poolAddress: string,
  timeframe: string,
): Promise<number | null> {
  const params = new URLSearchParams({
    page_size: "1",
    timeframe,
    filter_by: `pool_address=${poolAddress}`,
  });
  try {
    const res = await ctx.fetchImpl(`${POOL_DISCOVERY_BASE}/pools?${params.toString()}`);
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: Array<{ volume?: number }> };
    const vol = body.data?.[0]?.volume;
    return typeof vol === "number" && Number.isFinite(vol) ? vol : null;
  } catch {
    return null;
  }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run test/screening/feeMetrics.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck + commit**

```bash
npm run typecheck
git add src/screening/feeMetrics.ts test/screening/feeMetrics.test.ts
git commit -m "feat(watch): getPoolVolume short-window fetch (fail-safe)"
```

---

### Task 2: `minEntryVol1hUsd` + `triggerTimeframe` config

**Files:**
- Modify: `src/db/repos/config.ts`
- Test: `test/db/repos/config.test.ts`, `test/mcp/tools.test.ts`

**Interfaces:**
- Produces: `RuntimeConfig.minEntryVol1hUsd: number` (default `5000`), `RuntimeConfig.triggerTimeframe: string` (default `"1h"`).

- [ ] **Step 1: Write the failing tests**

In `test/db/repos/config.test.ts`, append:

```typescript
test("minEntryVol1hUsd and triggerTimeframe defaults", () => {
  seedDefaults(db);
  const c = getConfig(db);
  expect(c.minEntryVol1hUsd).toBe(5000);
  expect(c.triggerTimeframe).toBe("1h");
});
```

In `test/mcp/tools.test.ts`, append (uses the file's `makeTestContext` + `tc` + global `tools`):

```typescript
test("update_config rejects a non-numeric minEntryVol1hUsd (anti-poison)", async () => {
  const ctx = makeTestContext();
  const r = await tools.update_config.handler(tc(ctx), { key: "minEntryVol1hUsd", value: "abc" });
  expect((r as { success: boolean }).success).toBe(false);
});
```

- [ ] **Step 2: Run to verify fail**

Run: `npx vitest run test/db/repos/config.test.ts test/mcp/tools.test.ts -t "minEntryVol1hUsd"`
Expected: FAIL — keys absent.

- [ ] **Step 3: Implement**

In `src/db/repos/config.ts`, add to the `RuntimeConfig` interface after `minEntryDailyYieldPct`:

```typescript
  minEntryVol24hUsd: number;    // pool 24h volume floor (dead-pool kill)
  minEntryDailyYieldPct: number; // size-diluted daily fee-yield hurdle
  minEntryVol1hUsd: number;     // watchlist trigger floor over the trigger window (default 5000)
  triggerTimeframe: string;     // Meteora timeframe for the watchlist volume trigger (default "1h")
```

And to `DEFAULT_CONFIG` after `minEntryDailyYieldPct`:

```typescript
  minEntryDailyYieldPct: 1.0,
  minEntryVol1hUsd: 5000,
  triggerTimeframe: "1h",
```

(`update_config` validates numeric keys generically, so `minEntryVol1hUsd` gets anti-poison automatically; `triggerTimeframe` is a string key stored as-is — a bad value fails safe downstream via `getPoolVolume` returning null. No `tools.ts` change.)

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run test/db/repos/config.test.ts test/mcp/tools.test.ts -t "minEntryVol1hUsd"`
Expected: PASS (both).

- [ ] **Step 5: Typecheck + commit**

```bash
npm run typecheck
git add src/db/repos/config.ts test/db/repos/config.test.ts test/mcp/tools.test.ts
git commit -m "feat(watch): minEntryVol1hUsd + triggerTimeframe config"
```

---

### Task 3: Rename `trigger_vol24h_usd` → `trigger_vol_usd` (behavior-preserving)

**Files:**
- Modify: `src/db/schema.ts` (CREATE TABLE column + migration)
- Modify: `src/db/types.ts` (`WatchlistRow`)
- Modify: `src/db/repos/watchlist.ts` (`WatchInput` field + SQL)
- Modify: `src/strategy/watchTrigger.ts` (param names only)
- Modify: `src/mcp/tools.ts` (`watch_add` param + default; `check_watch` references)
- Test: `test/db/repos/watchlist.test.ts`, `test/mcp/tools.test.ts`

**Interfaces:**
- Consumes: `minEntryVol1hUsd` (Task 2).
- Produces: `WatchlistRow.trigger_vol_usd: number`; `WatchInput.triggerVolUsd?: number`. The trigger threshold default at `watch_add` becomes `minEntryVol1hUsd`. No behavior change to the trigger comparison yet (still uses the 24h economics volume).

- [ ] **Step 1: Update the failing tests to the new names**

In `test/db/repos/watchlist.test.ts`, replace every `triggerVol24hUsd` (input) with `triggerVolUsd` and every `trigger_vol24h_usd` (row) with `trigger_vol_usd`. The three assertions become `expect(row?.trigger_vol_usd).toBe(50_000)`, `.toBe(0)`, and `.toBe(75_000)` respectively, with `watchAdd(db, { pool: "poolA", token: "Meepcat-SOL", triggerVolUsd: 50_000 }, 1000)` etc.

In `test/mcp/tools.test.ts`, update the `watch_add then check_watch` test's list assertion:

```typescript
  const list = await tools.list_watch.handler(tc(ctx), {}) as Array<{ pool: string; trigger_vol_usd: number }>;
  expect(list).toHaveLength(1);
  expect(list[0].trigger_vol_usd).toBe(getConfig(db).minEntryVol1hUsd);
```

Add a migration test to `test/db/repos/watchlist.test.ts`:

```typescript
test("migration renames trigger_vol24h_usd to trigger_vol_usd on a pre-existing table", () => {
  const fresh = new (require("better-sqlite3"))(":memory:");
  fresh.exec(`CREATE TABLE watchlist (
    pool TEXT PRIMARY KEY, token TEXT NOT NULL DEFAULT '', base_mint TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '', trigger_vol24h_usd REAL NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '', added_at INTEGER NOT NULL, last_checked_at INTEGER);`);
  applySchema(fresh); // must not throw; renames the column
  const cols = (fresh.prepare("PRAGMA table_info(watchlist)").all() as { name: string }[]).map((c) => c.name);
  expect(cols).toContain("trigger_vol_usd");
  expect(cols).not.toContain("trigger_vol24h_usd");
});
```

Ensure the test file imports `applySchema` from `../../../src/db/schema.js`.

- [ ] **Step 2: Run to verify fail**

Run: `npx vitest run test/db/repos/watchlist.test.ts test/mcp/tools.test.ts`
Expected: FAIL — old names still in source; migration absent.

- [ ] **Step 3: Schema column + migration**

In `src/db/schema.ts`, in the `watchlist` CREATE TABLE, rename the column:

```sql
  reason TEXT NOT NULL DEFAULT '',
  trigger_vol_usd REAL NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
```

And add an idempotent migration, called from `applySchema` after the existing `migratePositionsClaimedFees(db)`:

```typescript
export function applySchema(db: Database): void {
  db.exec(SCHEMA_SQL);
  migratePositionsClaimedFees(db);
  migrateWatchlistTriggerColumn(db);
}

/** Rename watchlist.trigger_vol24h_usd → trigger_vol_usd on DBs created before the
 *  window-agnostic name. Idempotent: only renames when the old column is present
 *  and the new one is absent. */
function migrateWatchlistTriggerColumn(db: Database): void {
  const cols = db.prepare("PRAGMA table_info(watchlist)").all() as { name: string }[];
  const names = cols.map((c) => c.name);
  if (names.includes("trigger_vol24h_usd") && !names.includes("trigger_vol_usd")) {
    db.exec("ALTER TABLE watchlist RENAME COLUMN trigger_vol24h_usd TO trigger_vol_usd");
  }
}
```

- [ ] **Step 4: Type + repo rename**

In `src/db/types.ts`, `WatchlistRow`: `trigger_vol24h_usd: number;` → `trigger_vol_usd: number;`.

In `src/db/repos/watchlist.ts`:
- `WatchInput.triggerVol24hUsd?: number;` → `triggerVolUsd?: number;`
- INSERT column list `trigger_vol24h_usd` → `trigger_vol_usd`; the `ON CONFLICT … DO UPDATE SET` line `trigger_vol24h_usd = excluded.trigger_vol24h_usd` → `trigger_vol_usd = excluded.trigger_vol_usd`; the bound value `item.triggerVol24hUsd ?? 0` → `item.triggerVolUsd ?? 0`.

- [ ] **Step 5: watchTrigger param rename (cosmetic)**

In `src/strategy/watchTrigger.ts`, rename the function params and update the doc comment to be window-agnostic:

```typescript
/**
 * @param curVolUsd      the pool's CURRENT trigger-window volume (USD), fetched live
 * @param triggerVolUsd  the stored re-entry threshold (USD)
 */
export function evalWatchTrigger(curVolUsd: number, triggerVolUsd: number): WatchTriggerResult {
  if (!Number.isFinite(curVolUsd) || !Number.isFinite(triggerVolUsd) || triggerVolUsd <= 0) {
    return { triggered: false, reason: "invalid or missing volume data" };
  }
  if (curVolUsd >= triggerVolUsd) {
    return { triggered: true, reason: `vol $${fmt(curVolUsd)} ≥ trigger $${fmt(triggerVolUsd)}` };
  }
  return { triggered: false, reason: `vol $${fmt(curVolUsd)} < trigger $${fmt(triggerVolUsd)}` };
}
```

(The calls are positional, so existing `evalWatchTrigger` tests are unaffected.)

- [ ] **Step 6: tools.ts rename (watch_add default + check_watch references)**

In `src/mcp/tools.ts`, `watch_add`: input `triggerVol24hUsd: z.number().positive().optional()` → `triggerVolUsd: z.number().positive().optional()`; and the stored value `triggerVol24hUsd: (a.triggerVol24hUsd as number | undefined) ?? cfg.minEntryVol24hUsd` → `triggerVolUsd: (a.triggerVolUsd as number | undefined) ?? cfg.minEntryVol1hUsd`.

In `check_watch`, rename the two references to the renamed column (behavior unchanged this task — trigger still uses the 24h `vol24hUsd`):
- the early-return field and the final-return field `triggerVol24hUsd: item.trigger_vol24h_usd` → `triggerVolUsd: item.trigger_vol_usd`;
- `const trigger = evalWatchTrigger(vol24hUsd, item.trigger_vol24h_usd);` → `... item.trigger_vol_usd);`.

- [ ] **Step 7: Run to verify pass**

Run: `npx vitest run test/db/repos/watchlist.test.ts test/mcp/tools.test.ts test/strategy/watchTrigger.test.ts`
Expected: PASS (rename complete; `watch_add` default is now `minEntryVol1hUsd`; behavior otherwise identical).

- [ ] **Step 8: Typecheck + full suite + commit**

```bash
npm run typecheck && npm test
git add src/db/schema.ts src/db/types.ts src/db/repos/watchlist.ts src/strategy/watchTrigger.ts src/mcp/tools.ts test/db/repos/watchlist.test.ts test/mcp/tools.test.ts
git commit -m "refactor(watch): rename trigger_vol24h_usd -> trigger_vol_usd (window-agnostic) + migration"
```

---

### Task 4: Split the trigger onto the short window

**Files:**
- Modify: `src/mcp/tools.ts` (`check_watch` handler)
- Test: `test/mcp/tools.test.ts`

**Interfaces:**
- Consumes: `getPoolVolume` (Task 1), `cfg.triggerTimeframe` (Task 2), `item.trigger_vol_usd` (Task 3).
- Produces: `check_watch` evaluates the trigger from a short-window volume (manual `triggerVolUsd` override, else `getPoolVolume(ctx, pool, cfg.triggerTimeframe)`), decoupled from the 24h economics. Response gains `triggerTimeframe` and `curTriggerVolUsd`; `vol24hUsd` may be `null` when economics are unavailable.

- [ ] **Step 1: Update + add the failing tests**

In `test/mcp/tools.test.ts`:

In the `watch_add then check_watch` test, the manual checks must now supply the trigger volume explicitly (manual `vol24hUsd` no longer drives the trigger). Replace the four `check_watch` calls with:

```typescript
  // below trigger -> not triggered, no economics -> not deploy-ready
  const cold = await tools.check_watch.handler(tc(ctx), { pool: "poolA", triggerVolUsd: 2_000, vol24hUsd: 2_000 }) as { triggered: boolean; deployReady: boolean; entry: unknown };
  expect(cold.triggered).toBe(false); // 2,000 < default trigger 5,000
  expect(cold.entry).toBeNull();
  expect(cold.deployReady).toBe(false);

  // trigger volume recovered but economics omitted -> triggered, still not deploy-ready
  const warm = await tools.check_watch.handler(tc(ctx), { pool: "poolA", triggerVolUsd: 80_000, vol24hUsd: 80_000 }) as { triggered: boolean; deployReady: boolean };
  expect(warm.triggered).toBe(true);
  expect(warm.deployReady).toBe(false);

  // full economics, healthy yield -> deployReady
  const hot = await tools.check_watch.handler(tc(ctx), { pool: "poolA", triggerVolUsd: 80_000, vol24hUsd: 80_000, feePerDayUsd: 600, poolTvlUsd: 30_000, positionUsd: 200 }) as { triggered: boolean; deployReady: boolean; entry: { ok: boolean } };
  expect(hot.triggered).toBe(true);
  expect(hot.entry.ok).toBe(true);
  expect(hot.deployReady).toBe(true);

  // triggered but yield too low -> not deploy-ready
  const thin = await tools.check_watch.handler(tc(ctx), { pool: "poolA", triggerVolUsd: 80_000, vol24hUsd: 80_000, feePerDayUsd: 1, poolTvlUsd: 30_000, positionUsd: 200 }) as { deployReady: boolean; entry: { ok: boolean } };
  expect(thin.entry.ok).toBe(false);
  expect(thin.deployReady).toBe(false);
```

In `check_watch fetches live Meteora metrics when economics omitted`, the handler now makes TWO `/pools` calls (24h economics + trigger window). Replace the single ordered assertion with an order-independent one:

```typescript
  const urls = (fetchImpl as any).mock.calls.map((c: any[]) => String(c[0]));
  expect(urls.some((u: string) => u.includes("timeframe=24h"))).toBe(true);
  expect(urls.some((u: string) => u.includes("timeframe=1h"))).toBe(true);
```

(The mock returns `volume: 80_000` for every `/pools` call, so the live trigger volume is 80,000 ≥ the default 5,000 trigger → triggered; economics still resolve from the same body. The existing `r.triggered`/`r.entry.ok`/`r.deployReady` assertions stay.)

Add a new test proving independence — the trigger fires on the short window even while 24h economics are mid-fetch:

```typescript
test("check_watch trigger uses the short window, independent of 24h economics", async () => {
  const ctx = makeTestContext();
  await tools.watch_add.handler(tc(ctx), { pool: "poolA", triggerVolUsd: 5_000 });
  // 1h volume given via manual triggerVolUsd; no 24h economics -> triggered, entry null
  const r = await tools.check_watch.handler(tc(ctx), { pool: "poolA", triggerVolUsd: 9_000 }) as { triggered: boolean; deployReady: boolean; entry: unknown; triggerTimeframe: string; curTriggerVolUsd: number };
  expect(r.triggered).toBe(true);
  expect(r.curTriggerVolUsd).toBe(9_000);
  expect(r.triggerTimeframe).toBe("1h");
  expect(r.entry).toBeNull();
  expect(r.deployReady).toBe(false);
});
```

(The `converts positionSol` and `fail-safe when the live fetch errors` tests need no change: the fail-safe test's 500 fetch makes both `getPoolVolume` and `getPoolMetrics24h` return null → not triggered, reason contains "unavailable"; the positionSol test's mock returns volume 80,000 for the trigger fetch too.)

- [ ] **Step 2: Run to verify fail**

Run: `npx vitest run test/mcp/tools.test.ts -t "check_watch"`
Expected: FAIL — `curTriggerVolUsd`/`triggerTimeframe` absent; manual `vol24hUsd` no longer triggers without the split.

- [ ] **Step 3: Implement the split in `check_watch`**

Ensure `getPoolVolume` is imported in `src/mcp/tools.ts` (alongside `getPoolMetrics24h`):

```typescript
import { getPoolMetrics24h, getPoolVolume } from "../screening/feeMetrics.js";
```

Add the input field to the `check_watch` `inputSchema`:

```typescript
        triggerVolUsd: z.number().optional(),
```

Replace the handler body from the economics-sourcing block through the end with this (it removes the early-return on a failed 24h fetch — the trigger is now independent — and sources the trigger from the short window):

```typescript
        // Economics (24h) for the entry gate: manual override or live fetch.
        const econManual = a.vol24hUsd !== undefined;
        let vol24hUsd: number | null;
        let feePerDayUsd: number | undefined;
        let poolTvlUsd: number | undefined;
        let source: "manual" | "live";
        if (econManual) {
          vol24hUsd = a.vol24hUsd as number;
          feePerDayUsd = a.feePerDayUsd as number | undefined;
          poolTvlUsd = a.poolTvlUsd as number | undefined;
          source = "manual";
        } else {
          const live = await getPoolMetrics24h(t.ctx, pool);
          if (live) {
            vol24hUsd = live.vol24hUsd;
            feePerDayUsd = live.feePerDayUsd;
            poolTvlUsd = live.tvlUsd;
          } else {
            vol24hUsd = null;
          }
          source = "live";
        }

        // Trigger volume over the configured SHORT window: manual override or live fetch.
        const curTriggerVolUsd =
          a.triggerVolUsd !== undefined
            ? (a.triggerVolUsd as number)
            : await getPoolVolume(t.ctx, pool, cfg.triggerTimeframe);
        const trigger =
          a.triggerVolUsd === undefined && curTriggerVolUsd === null
            ? { triggered: false, reason: "live trigger volume unavailable" }
            : evalWatchTrigger(curTriggerVolUsd ?? NaN, item.trigger_vol_usd);

        // Resolve the position size in USD for the economics gate.
        let positionUsd = a.positionUsd as number | undefined;
        const positionSol = a.positionSol as number | undefined;
        let solPriceUsd: number | undefined;
        if (positionUsd === undefined && positionSol !== undefined) {
          const p = (await getTokenInfo(t.ctx, SOL_MINT))[0]?.price;
          if (typeof p === "number" && Number.isFinite(p) && p > 0) {
            solPriceUsd = p;
            positionUsd = positionSol * p;
          }
        }
        const canEntry =
          vol24hUsd !== null && positionUsd !== undefined && feePerDayUsd !== undefined && poolTvlUsd !== undefined;
        const entry = canEntry
          ? entryGate(
              { vol24hUsd: vol24hUsd as number, feePerDayUsd: feePerDayUsd as number, poolTvlUsd: poolTvlUsd as number, positionUsd: positionUsd as number },
              { minEntryVol24hUsd: cfg.minEntryVol24hUsd, minEntryDailyYieldPct: cfg.minEntryDailyYieldPct },
            )
          : null;

        return {
          pool,
          token: item.token,
          source,
          vol24hUsd,
          triggerTimeframe: cfg.triggerTimeframe,
          curTriggerVolUsd: curTriggerVolUsd ?? null,
          triggered: trigger.triggered,
          reason: trigger.reason,
          triggerVolUsd: item.trigger_vol_usd,
          reasonBlocked: item.reason,
          positionUsd: positionUsd ?? null,
          solPriceUsd: solPriceUsd ?? null,
          entry,
          deployReady: trigger.triggered && entry !== null && entry.ok,
        };
```

Update the `check_watch` `description` string: the trigger now uses the configured short window (default 1h) via a self-fetch, while the economics gate still uses 24h; pass `triggerVolUsd` to override the live trigger fetch and `vol24hUsd` (+ `feePerDayUsd`/`poolTvlUsd`) to override the economics fetch.

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run test/mcp/tools.test.ts -t "check_watch"`
Expected: PASS (all check_watch tests, including the new independence test).

- [ ] **Step 5: Typecheck + full suite + commit**

```bash
npm run typecheck && npm test
git add src/mcp/tools.ts test/mcp/tools.test.ts
git commit -m "feat(watch): trigger evaluates the configurable short window (default 1h)"
```

---

### Task 5: Sync the Hermes prompt doc

**Files:**
- Modify: `docs/hermes/agent-prompts.md`

**Interfaces:** none (documentation).

- [ ] **Step 1: Update the trigger-window wording**

In `docs/hermes/agent-prompts.md`, update the Screening and Watchlist prompts where they describe the watchlist trigger:
- Screening step 10b: "watch_add the pool with its 24h-volume re-entry trigger (defaults to minEntryVol24hUsd)" → "watch_add the pool with its short-window volume re-entry trigger (the trigger uses the configured triggerTimeframe, default 1h; the stored threshold defaults to minEntryVol1hUsd)".
- Watchlist Prompt 2, step 5: change "It self-fetches the pool's LIVE 24h volume / TVL / fees" to note it self-fetches the LIVE short-window (default 1h) volume for the trigger AND the 24h TVL/fees for the economics gate, returning deployReady = (short-window volume triggered AND entry.ok on 24h economics).
- Anywhere else that says the watchlist trigger is a "24h-volume" trigger → the configured short window (default 1h). Leave the entry-economics references on 24h.

- [ ] **Step 2: Verify + commit**

Run: `grep -n "24h-volume\|trigger" docs/hermes/agent-prompts.md` and confirm no remaining claim that the *trigger* is 24h (entry-economics 24h references are correct and stay).

```bash
git add docs/hermes/agent-prompts.md
git commit -m "docs(hermes): trigger uses configurable short window (default 1h)"
```

---

### Task 6: Full verification

**Files:** none.

- [ ] **Step 1: Typecheck (src + test)**

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 2: Full suite**

Run: `npm test`
Expected: all tests pass. If any pre-existing test still references `trigger_vol24h_usd` / `triggerVol24hUsd`, update it to the new name (do not weaken assertions).

- [ ] **Step 3: Build**

Run: `npm run build`
Expected: `tsc → dist/` clean.

---

## Self-Review

**Spec coverage:**
- `getPoolVolume` short-window fetch + fail-safe → Task 1.
- `minEntryVol1hUsd` + `triggerTimeframe` config + defaults + anti-poison → Task 2.
- Column rename + idempotent migration + type/repo/watchTrigger/tool renames → Task 3.
- Trigger split (short-window trigger, 24h economics, manual `triggerVolUsd`, response fields, removed early-return) → Task 4.
- Hermes prompt sync → Task 5.
- Fail-safe polarity (trigger null → not triggered; econ null → not deploy-ready; independent fetches) → Tasks 1 & 4.
- Entry gate stays 24h → Task 4 (entryGate inputs unchanged).
- Verification → Task 6.

**Placeholder scan:** No TBD/TODO; every code step shows full code. Test-edit steps name the exact files and the exact new assertions.

**Type consistency:** `getPoolVolume(ctx, pool, timeframe): Promise<number|null>` defined in Task 1, consumed identically in Task 4. `trigger_vol_usd` (row) / `triggerVolUsd` (input) / `minEntryVol1hUsd` / `triggerTimeframe` are introduced in Tasks 2-3 and used with the same names in Task 4. `evalWatchTrigger` keeps its two-positional-number signature (param rename only), so its existing tests and the new call site both hold.
