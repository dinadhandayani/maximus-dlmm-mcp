# Entry Yield Gate — size-aware entry economics (Option B)

**Date:** 2026-06-17
**Status:** approved-by-delegation (user delegated autonomous build)
**Replaces:** the hardcoded `volume >= $100k / 5m` entry signal on `tight_range_spot` + `spot_on_dump`.

## Problem

The strategy catalog gates entry on a flat raw-volume floor (`vol >= $100k/5m`, `catalog.ts:46,62`).
That floor is a blunt proxy for "will this position earn enough fees to justify the IL/slot risk."
It is wrong in two directions:

- **Too strict for small positions in young pools.** A 0.5 SOL stage-1 position barely dilutes a
  thin pool and can exit it without slippage, yet the flat $100k floor rejects it.
- **Not size-aware.** A large stage-3 position in that same pool *would* dilute the fee yield to
  nothing, but the flat floor treats both the same.

The floor is also a magic number duplicated across strategies, and it is **advisory only** — it lives
in `entrySignals` metadata consumed by the external harness, not enforced in any signing path.

## Insight

A position's expected daily fee yield is:

```
yourFeesPerDay   = poolFeesPerDay × positionUsd / (poolTvl + positionUsd)
yourDailyYield%  = yourFeesPerDay / positionUsd
                 = poolFeesPerDay / (poolTvl + positionUsd)
```

The `positionUsd` in the denominator is your own capital diluting the pool. For a tiny position the
term vanishes and the gate ≈ the pool's raw fee/TVL yield. For a large position it tightens
automatically. **This auto-tiers by position size (hence by wallet stage) without an explicit
per-stage table** — which is why we chose this over Option A (per-stage volume tiers).

## Design

### Pure function — `src/strategy/entry.ts`

```ts
export interface EntryGateConfig {
  minEntryVol24hUsd: number;     // absolute dead-pool floor on 24h volume
  minEntryDailyYieldPct: number; // hurdle on size-diluted daily fee yield
}

export interface EntryGateInput {
  vol24hUsd: number;     // pool 24h volume, USD — aliveness / exit-liquidity proxy
  feePerDayUsd: number;  // pool total fees/day, USD
  poolTvlUsd: number;    // pool TVL, USD
  positionUsd: number;   // intended position size, USD
}

export interface EntryGateResult {
  ok: boolean;
  reason: string;
  dilutedDailyYieldPct: number;
  effectiveTvlUsd: number;
}

export function entryGate(i: EntryGateInput, cfg: EntryGateConfig): EntryGateResult;
```

Two independent checks, both must pass:

1. **Absolute liquidity floor** — `vol24hUsd >= minEntryVol24hUsd`. Kills truly dead pools
   ($608/5m Meepcat) regardless of how good the yield% looks (a near-zero-TVL pool can show a huge
   yield% off noise/wash trades and be untradeable). This is the slippage/exit-liquidity axis.
2. **Size-diluted yield hurdle** — `dilutedDailyYieldPct >= minEntryDailyYieldPct`, where
   `dilutedDailyYieldPct = feePerDayUsd / (poolTvl + positionUsd) × 100`. This is the
   "worth-the-IL-risk" axis, and the part that auto-tiers by size.

**Fail-safe (money-safety invariant):** any NaN/Infinity input, `positionUsd <= 0`, or negative TVL
returns `{ ok: false }`. A missing price/volume must never produce a silent pass.

### Config knobs — `RuntimeConfig` (`src/db/repos/config.ts`)

Add two numeric keys to `RuntimeConfig` + `DEFAULT_CONFIG`:

```
minEntryVol24hUsd:     50_000   // $50k/24h dead-pool floor
minEntryDailyYieldPct: 1.0      // 1%/day diluted fee-yield hurdle (~365% gross APR)
```

Because they are numeric keys on `DEFAULT_CONFIG`, `update_config` type-validates them
automatically (`tools.ts:161`) — no new validation branch, the anti-poison invariant holds. They are
editable live and surface through `get_config`.

### MCP tool — `check_entry` (read-only)

New read/research tool. The harness already has every pool number from `screen_pools`; it derives
`feePerDayUsd` (e.g. `feeActiveTvlRatio × tvl` normalized to a day, or `vol × feeRate`) and a
`positionUsd` (from `get_sizing` × SOL price) and calls:

```
check_entry({ vol24hUsd, feePerDayUsd, poolTvlUsd, positionUsd })
  -> EntryGateResult
```

Read-only: no mutex, no signing, no DB write → does not touch any money-safety path. Brings the
tool count 23 → 24.

### Catalog wording — `src/strategy/catalog.ts`

Replace the two `{ signal: "volume", op: ">=", value: 100000, ... }` entries with:

```ts
{ signal: "entryGate",
  note: "passes check_entry: 24h-vol floor + size-diluted daily fee-yield hurdle (config: minEntryVol24hUsd, minEntryDailyYieldPct)" }
```

### Harness-rule wording (for the agent prompt / management cron)

> **Entry economics gate.** Before any deploy, call `check_entry` with the pool's 24h volume, the
> pool's fees-per-day (USD), the pool TVL, and your intended position size (USD = suggested SOL ×
> SOL price). Deploy only if `ok: true`. The gate enforces two things: the pool must clear the
> absolute 24h-volume floor (`minEntryVol24hUsd`) so you can earn and exit without being the
> liquidity, **and** your *size-diluted* daily fee yield must clear `minEntryDailyYieldPct` — i.e.
> after your own capital joins the pool, the position still pays enough to justify the IL risk. A
> small position in a thin-but-churning pool can pass; a large position in that same pool will be
> rejected because it dilutes the yield. Do not override a `false` result by re-deriving the numbers
> more optimistically.

## Testing — `test/strategy/entry.test.ts`

- dead pool (vol below floor) → reject on liquidity, regardless of yield
- thin pool + small position → pass (low dilution)
- thin pool + large position → reject (dilution kills yield)
- healthy deep pool → pass
- NaN / missing / zero-position → reject (fail-safe)
- Meepcat-shaped numbers → reject

## Out of scope (YAGNI)

- No enforcement in the guardian/deploy signing path — gate stays advisory, harness-driven, matching
  how `entrySignals` already work.
- No automatic `feePerDayUsd` derivation inside the tool (avoids guessing Meteora API timeframe
  semantics) — the harness supplies normalized daily numbers.
- No per-stage table — the dilution term subsumes it.
