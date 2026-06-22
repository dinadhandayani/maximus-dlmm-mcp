# Maximus Strategy Knowledge + Sizing — Design (Sub-project 1 of 3)

> ⚠️ **PARTIALLY SUPERSEDED (2026-06-22).** The strategy *catalog* portion of
> this design was removed — `src/strategy/catalog.ts` and the `get_strategies`
> MCP tool no longer exist. Meteora's 3 on-chain `StrategyType`s
> (`spot`/`curve`/`bid_ask`) are what Maximus routes on; deploy recipes are
> harness-side knowledge in `docs/strategy-recipes.md`. The **sizing**
> (`sizingGuard`), **entry** (`entryGate`), and **watchTrigger** portions of
> this design are still live.

**Date:** 2026-06-16
**Status:** Design (pending review)
**Part of:** "How the agent chooses a strategy." Three sub-projects, this is #1.

## Context

Maximus has no LLM — the strategy *decision* lives in the external agent harness. This sub-project gives the harness the knowledge to choose well and gives maximus the one deterministic guardrail a human insisted on (size caps). It encodes an experienced LP trader's framework: two sizing philosophies (flat vs compound), three capital stages, and six named strategies, each with entry signals and a deploy recipe.

The harness reads the strategy **catalog** and the **sizing** suggestion, matches them against live **pool signals** (now surfaced by `screen_pools`), and calls `deploy_position`. Maximus serves the knowledge and **enforces a hard size cap** — it refuses an oversized deploy regardless of what the harness asks.

This is the foundation. Sub-project 2 adds the execution primitives some strategies need (`%-range → bins`, token-side deploy); sub-project 3 adds the bid-ask flip lifecycle. The catalog marks each strategy `executableNow` so the harness only picks deployable ones this phase.

## Scope

**In scope (this sub-project):**
- Strategy catalog (6 strategies as static, typed data).
- Sizing framework: flat/compound, three stages, `suggestSizing` (advisory) + `sizingGuard` (hard cap).
- Signal enrichment: `priceChangePct` + `priceTrend` added to discovery → surfaced by `screen_pools`.
- Runtime-config additions for sizing.
- MCP tools: `get_strategies`, `get_sizing`; `deploy_position` enforces `sizingGuard`.

**Deferred:**
- Sub-project 2: `%-range → bins` helper (refines `spot_wide`), token-side deploy (buy-then-deploy-token-only).
- Sub-project 3: bid-ask flip lifecycle (managed multi-leg automation).

## Architecture

A new pure `src/strategy/` module (catalog + sizing), a small signal-enrichment in `src/screening/`, sizing keys in runtime config, and three touch-points in `src/mcp/tools.ts` (two new read tools + a guard in `deploy_position`). No new external dependencies. Everything is unit-testable against fakes; the catalog and sizing functions are pure.

```
harness ──▶ get_strategies      (catalog: which strats, conditions, recipe)
        ──▶ screen_pools        (pools + signals: priceChangePct, vol/5m, …)
        ──▶ get_sizing          (stage + per-position SOL for wallet + mode)
            │  picks strat + pool + size
            ▼
        ──▶ deploy_position     (sizingGuard refuses oversized) ──▶ guardian manages
```

## Components

### 1. `src/strategy/catalog.ts` (pure data)

```ts
export type StratSide = "sol" | "token" | "sol_to_token";
export type StratType = "spot" | "bid_ask" | "curve";

export interface RangeRecipe { binsBelow: number; binsAbove: number; note?: string; }
export interface EntrySignal { signal: string; op?: ">=" | "<=" | ">" | "<"; value?: number; note?: string; }

export interface StrategyDef {
  id: string;
  label: string;
  stages: number[];          // 1 | 2 | 3
  side: StratSide;
  strategyType: StratType;
  range: RangeRecipe;
  entrySignals: EntrySignal[];
  managed: boolean;          // true → needs the guardian flip lifecycle (sub-proj 3)
  executableNow: boolean;    // false → execution lands in a later sub-project
  riskNote: string;
}
```

The six entries (concrete values):

| id | stages | side | type | range (bins) | entrySignals | managed | executableNow |
|---|---|---|---|---|---|---|---|
| `tight_range_spot` | [1] | sol | spot | below 25 / above 0 | priceChangePct ≥ 0; volume ≥ 100000; note "good narrative" | false | true |
| `spot_on_dump` | [2] | sol | spot | below 30 / above 0 | priceChangePct ≤ -30; volume ≥ 100000; note "healthy dump, must retrace" | false | true |
| `retrace_bid_ask` | [2] | sol | bid_ask | below 20 / above 0 | priceChangePct ≥ 0 (pumping) | false | true |
| `spot_wide` | [3] | sol | spot | below 60 / above 0 | priceChangePct ≥ 0; note "mcap-capped; approximates −80/−90%, refined by %-range helper" | false | true |
| `token_side` | [1] | token | spot | below 0 / above 25 | note "runner at bottom or dumped 50–70% with healthy community" | false | false |
| `bid_ask_flip` | [1] | sol_to_token | bid_ask | below 20 / above 0 | note "single-side SOL entry; flips to token-only on conversion" | true | false |

`side: "sol"` ⇒ liquidity below the active bin (SOL bids). `side: "token"` ⇒ above the active bin (token asks). `range.binsBelow/binsAbove` are passed straight to `deploy_position`. `spot_wide`'s 60-bin approximation is intentional and documented; sub-project 2 replaces it with a true −80/−90% price-range conversion.

### 2. `src/strategy/sizing.ts` (pure)

```ts
export type SizingMode = "flat" | "compound";

export interface SizingConfig {     // a slice of RuntimeConfig
  sizingMode: SizingMode;
  baseSizeSol: number;              // flat per-position size
  compoundFraction: number;         // compound per-position = walletSol * this
  stage2MinSol: number;             // wallet ≥ this → stage 2
  stage3MinSol: number;             // wallet ≥ this → stage 3
  maxWalletFraction: number;        // hard cap: per-position ≤ walletSol * this
  lowMcapThreshold: number;         // mcap below this is "low"
  lowMcapMaxSol: number;            // hard cap for low-mcap positions
  maxPositionSol: number;           // global hard cap
}

export interface SizingSuggestion { stage: number; mode: SizingMode; perPositionSol: number; walletSol: number; }
export interface GuardResult { ok: boolean; reason?: string; cappedSol?: number; }

export function suggestSizing(walletSol: number, cfg: SizingConfig): SizingSuggestion;
export function sizingGuard(amountSol: number, mcap: number, walletSol: number, cfg: SizingConfig): GuardResult;
```

`suggestSizing`: `stage = walletSol ≥ stage3MinSol ? 3 : walletSol ≥ stage2MinSol ? 2 : 1`. `perPositionSol = mode === "compound" ? walletSol * compoundFraction : baseSizeSol`, then clamped to `walletSol * maxWalletFraction`. Advisory only.

`sizingGuard` (the hard rule; first failing check wins):
1. `amountSol ≤ 0` → reject "amount must be positive".
2. `amountSol > walletSol` → reject "exceeds wallet balance".
3. `amountSol > walletSol * maxWalletFraction` → reject "exceeds maxWalletFraction (<frac>)".
4. `mcap < lowMcapThreshold && amountSol > lowMcapMaxSol` → reject "low-mcap cap: ≤<lowMcapMaxSol> SOL under <threshold> mcap".
5. `amountSol > maxPositionSol` → reject "exceeds maxPositionSol".
6. else `{ ok: true }`.

### 3. Signal enrichment (`src/screening/`)

`ScreenPool` gains `priceChangePct: number` (from discovery `pool_price_change_pct`) and `priceTrend: string | null` (from `price_trend`). `discovery.ts` normalizes them; `screen_pools` candidates already pass `ScreenPool` fields through, so the harness sees them. `volume` is already per-5m at the default `timeframe: "5m"`, so the catalog's `volume ≥ 100000` checks against it directly. (No new request; these fields are already in the discovery response.)

### 4. Runtime-config additions (`src/db/repos/config.ts`)

Add to `RuntimeConfig` + `DEFAULT_CONFIG`:

| key | default | meaning |
|---|---|---|
| `sizingMode` | `"flat"` | flat or compound |
| `baseSizeSol` | `1` | flat per-position SOL |
| `compoundFraction` | `0.1` | compound per-position = wallet × this |
| `stage2MinSol` | `10` | wallet ≥ → stage 2 |
| `stage3MinSol` | `100` | wallet ≥ → stage 3 |
| `maxWalletFraction` | `0.5` | hard cap fraction |
| `lowMcapThreshold` | `1_000_000` | low-mcap boundary |
| `lowMcapMaxSol` | `40` | low-mcap hard cap (the human's rule) |
| `maxPositionSol` | `100` | global hard cap |

`sizingMode` is a string; `setConfig`/`update_config` currently accept `number`. `update_config` will be widened to accept `string | number` so `sizingMode` is settable. All other keys are numbers.

### 5. MCP tools (`src/mcp/tools.ts`)

- **`get_strategies`** — `{ executableOnly?: boolean }` → the catalog (filtered to `executableNow` when `executableOnly`). Read-only.
- **`get_sizing`** — `{}` → fetch `getWalletBalances(ctx).solBalance`, read sizing config, return `suggestSizing(walletSol, cfg)` plus the active caps. Read-only.
- **`deploy_position`** — add required `mcap: number` (the harness has it from the `screen_pools` candidate). Before deploying: fetch wallet SOL, call `sizingGuard(amountSol, mcap, walletSol, cfg)`; if `!ok`, return `{ success: false, error: <reason> }` **without** touching the chain. Otherwise proceed as today. The guard runs inside the existing `mutex.runExclusive` block (so the wallet read + deploy are atomic) and the refusal is logged as a harness decision.

## Data flow

1. Harness calls `get_strategies` once (learns the menu) and `get_sizing` (sizing for its wallet + mode).
2. Per opportunity: `screen_pools` → ranked candidates with `priceChangePct`, `priceTrend`, `volume`, `feeActiveTvlRatio`, `mcap`, etc.
3. Harness matches a strategy's `entrySignals` against a candidate, picks `amountSol` (≤ the `get_sizing` suggestion), and calls `deploy_position` with the strategy's `range` recipe + the candidate's `mcap`.
4. `sizingGuard` caps it; on pass the position deploys and the guardian (existing) manages it.

## Error handling

- Pure functions never throw on valid-typed input; `sizingGuard` returns a structured `{ ok, reason }` (no exceptions).
- `get_sizing` degrades if the balance fetch fails: returns `walletSol: 0` and `stage: 1` with a `note` rather than throwing (consistent with the codebase's fail-safe HTTP pattern).
- `deploy_position`'s guard refusal is a normal `{ success: false, error }` result + a logged decision, not a thrown error.

## Testing

- **catalog**: every entry has the required fields; `executableNow` is `false` exactly for `token_side` + `bid_ask_flip`; six entries.
- **suggestSizing**: flat returns `baseSizeSol`; compound returns `walletSol × compoundFraction`; both clamp to `walletSol × maxWalletFraction`; stage thresholds (boundaries at `stage2MinSol`, `stage3MinSol`).
- **sizingGuard**: each of the five reject branches at its boundary (e.g. `amountSol == lowMcapMaxSol` passes, `+epsilon` rejects when low-mcap), plus the happy path.
- **config**: new keys seed with defaults; `sizingMode` round-trips as a string.
- **discovery**: `priceChangePct`/`priceTrend` normalize from the raw fields (and default sanely when absent).
- **mcp**: `get_strategies` returns the catalog (and filters on `executableOnly`); `deploy_position` refuses an oversized amount (guard wired) and logs the refusal; a within-cap deploy proceeds.

## Open questions

None blocking. Sub-projects 2 and 3 are separately specced; `spot_wide`'s bin approximation and the deferred `token_side`/`bid_ask_flip` execution are explicitly flagged in the catalog via `executableNow` and the `range.note`.
