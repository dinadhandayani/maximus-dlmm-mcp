# Watchlist Trigger — Configurable Short Window (default 1h)

**Date:** 2026-06-18
**Status:** Approved design — ready for implementation plan

## Problem

The watchlist re-entry trigger compares a pool's **24h** volume against a stored
threshold (`check_watch` → `getPoolMetrics24h` → `evalWatchTrigger`). The
Watchlist lane re-polls every 15 minutes, but 24h volume is sluggish: a pool that
just woke up in the last hour barely moves its 24h number, so the trigger lags the
wake-up by hours — defeating the point of a tight re-poll cadence.

## Goal

Make the **volume trigger** use a short, configurable window (default 1h) so a
wake-up is detected within the hour, while leaving the **entry-economics gate**
(`entryGate`: dead-pool floor + size-diluted daily fee-yield hurdle) on 24h, where
a stable rate belongs. This is "Option A — trigger-only": the trigger reacts fast;
the economics gate stays conservative.

## Decisions (locked)

1. **Configurable window.** New `RuntimeConfig.triggerTimeframe` (string), default
   `"1h"`. Tunable to `"30m"`, `"2h"`, etc. without code changes (mirrors the
   existing `ScreeningConfig.timeframe` pattern). Meteora supports short windows
   (discovery already defaults to `"5m"`).
2. **Explicit 1h threshold.** New `RuntimeConfig.minEntryVol1hUsd` (number),
   default `5000`. A pool doing $5k in one hour annualizes well above the 24h
   `minEntryVol24hUsd` floor (50k) — a genuine wake-up. Tunable.
3. **Column rename.** The stored threshold `watchlist.trigger_vol24h_usd` →
   `trigger_vol_usd` (window-agnostic). Keeping a `24h` name on a 1h value is a
   poison-trap. Idempotent migration.
4. **Entry gate unchanged.** `entryGate` keeps consuming 24h volume / TVL /
   fee-per-day. Only the trigger window changes.

## Data flow (after)

`check_watch` performs TWO independent fetches:

- **Trigger:** `getPoolVolume(ctx, pool, cfg.triggerTimeframe)` → current
  trigger-window volume (USD). Compared via `evalWatchTrigger(curTriggerVolUsd,
  item.trigger_vol_usd)`.
- **Economics:** `getPoolMetrics24h(ctx, pool)` → `{ vol24hUsd, tvlUsd,
  feePerDayUsd }`, fed to `entryGate` (unchanged).

`deployReady = triggered (short window) AND entry.ok (24h)`. The two fetches fail
independently; either failing is fail-safe (trigger fetch fail → not triggered;
economics fetch fail → `entry = null` → not deploy-ready).

## Components

### 1. `src/screening/feeMetrics.ts`

Add a focused fetch:

```ts
export async function getPoolVolume(
  ctx: ChainContext,
  poolAddress: string,
  timeframe: string,
): Promise<number | null>;
```

- Hits the same `${POOL_DISCOVERY_BASE}/pools?page_size=1&timeframe=<tf>&filter_by=pool_address=<pool>`
  endpoint, returns `row.volume` (USD) for that window.
- Non-OK / missing / non-finite / throw → `null` (fail-safe; caller treats null as
  not-triggered).
- `getPoolMetrics24h` and `getPoolFeePerTvl24h` are unchanged (still `"24h"`).

### 2. `src/db/repos/config.ts`

Add to `RuntimeConfig` (near the entry-economics keys):

```ts
  minEntryVol24hUsd: number;
  minEntryDailyYieldPct: number;
  minEntryVol1hUsd: number;     // watchlist trigger floor (trigger window), default 5000
  triggerTimeframe: string;     // Meteora timeframe for the watchlist volume trigger, default "1h"
```

`DEFAULT_CONFIG`: `minEntryVol1hUsd: 5000`, `triggerTimeframe: "1h"`.

`update_config`: numeric keys are validated generically (so `minEntryVol1hUsd`
gets anti-poison for free). `triggerTimeframe` is a string key — it bypasses the
numeric check and is stored as-is, exactly like `sizingMode` would if not
special-cased. No special validation is added: a bad timeframe makes Meteora error
→ `getPoolVolume` returns null → trigger fails safe (not triggered), never an
unsafe action. (Documented, not guarded.)

### 3. `src/db/schema.ts`

- CREATE TABLE `watchlist`: rename the column to `trigger_vol_usd REAL NOT NULL DEFAULT 0`.
- Idempotent migration (alongside the existing `claimed_fees_sol` migration
  pattern): if `PRAGMA table_info(watchlist)` shows `trigger_vol24h_usd` present
  and `trigger_vol_usd` absent → `ALTER TABLE watchlist RENAME COLUMN
  trigger_vol24h_usd TO trigger_vol_usd`. (SQLite ≥ 3.25, bundled with
  better-sqlite3 v12.)

### 4. `src/db/types.ts`

`WatchlistRow.trigger_vol24h_usd: number` → `trigger_vol_usd: number`.

### 5. `src/db/repos/watchlist.ts`

- `WatchInput.triggerVol24hUsd?` → `triggerVolUsd?`.
- The INSERT column list, the `ON CONFLICT … DO UPDATE` set, and the bound value
  use `trigger_vol_usd` / `item.triggerVolUsd`.

### 6. `src/strategy/watchTrigger.ts`

Rename the params to window-agnostic names — `evalWatchTrigger(curVolUsd,
triggerVolUsd)` — and update the doc comment (the function logic is unchanged: bad
data → `triggered:false`).

### 7. `src/mcp/tools.ts`

**`watch_add`:** input param `triggerVol24hUsd` → `triggerVolUsd`; the stored
default becomes `?? cfg.minEntryVol1hUsd` (was `minEntryVol24hUsd`); passes
`triggerVolUsd` into `watchAdd`.

**`check_watch`:**
- Add input `triggerVolUsd?: z.number().optional()` (manual override for the
  trigger window); keep `vol24hUsd?` for the economics override.
- Source the trigger volume: manual `triggerVolUsd` if given, else
  `getPoolVolume(ctx, pool, cfg.triggerTimeframe)`.
- Source the 24h economics exactly as today (manual `vol24hUsd` or
  `getPoolMetrics24h`). If the 24h live fetch fails (and no manual), economics are
  unavailable → `entry = null` (do NOT early-return; the trigger is now
  independent and still reported).
- `trigger = evalWatchTrigger(curTriggerVolUsd ?? NaN, item.trigger_vol_usd)`
  (null trigger volume → NaN → not triggered, fail-safe).
- `deployReady = trigger.triggered && entry !== null && entry.ok`.
- Update the response object: rename `triggerVol24hUsd` → `triggerVolUsd`
  (the stored threshold), add `triggerTimeframe` and `curTriggerVolUsd`; keep
  `vol24hUsd` (the economics number, `null` when unavailable).
- Update the tool description: the trigger uses the configured short window
  (default 1h); the economics gate still uses 24h.

### 8. `docs/hermes/agent-prompts.md`

Update the Screening and Watchlist prompts where they say the watchlist trigger is
a "24h-volume" trigger → the configured short window (default 1h); `watch_add`
default is now `minEntryVol1hUsd`.

## Error handling / fail-safe

- Trigger fetch (`getPoolVolume`) fail / bad data → `null` → `evalWatchTrigger`
  sees NaN → not triggered. Never a false entry signal.
- Economics fetch fail → `entry = null` → not deploy-ready.
- Bad `triggerTimeframe` value → Meteora error → null → not triggered.
- The two fetches are independent: one failing does not crash the handler or force
  the other's outcome. `check_watch` still returns a structured result and stamps
  `last_checked_at`.

## Testing

All tests inject `ChainContext` (fake `fetchImpl`) — no network.

- `getPoolVolume`: parses `row.volume` at the requested timeframe (assert the
  `timeframe=` query param is forwarded); non-OK / missing / non-finite / throw →
  `null`.
- `evalWatchTrigger`: unchanged behavior under the renamed params (existing tests
  updated for the new param names only).
- `watchlist` repo: `watchAdd` writes `trigger_vol_usd`; `getWatch`/`listWatch`
  read it back; migration test — a pre-existing table with `trigger_vol24h_usd`
  gets the column renamed by `applySchema` (idempotent, no throw on an
  already-migrated DB).
- `check_watch`:
  - Live: trigger uses the 1h fetch (`getPoolVolume`), economics use the 24h
    fetch; `deployReady = triggered AND entry.ok`.
  - 1h vol ≥ `trigger_vol_usd` but 24h economics fail → `entry null`, deployReady
    false, trigger still reported.
  - Manual `triggerVolUsd` overrides the live trigger fetch; manual `vol24hUsd`
    overrides economics.
  - Trigger fetch returns null → not triggered (fail-safe).
- `watch_add`: default threshold is `minEntryVol1hUsd` when `triggerVolUsd` omitted.
- Config: `getConfig` returns `minEntryVol1hUsd === 5000` and `triggerTimeframe ===
  "1h"` by default; `update_config` rejects a non-numeric `minEntryVol1hUsd`.

## Out of scope (YAGNI)

- Moving the entry-economics gate to a short window (Option B) — explicitly kept on
  24h.
- Per-pool trigger windows (the window is one global config).
- Validating `triggerTimeframe` against an allow-list (fail-safe already covers a
  bad value).
- Backfilling existing watchlist rows' thresholds from 24h to 1h scale: rows
  carry whatever value was stored; operators re-add or the Screening lane refreshes
  them. (Noted; the migration only renames the column, it does not rescale values.)
