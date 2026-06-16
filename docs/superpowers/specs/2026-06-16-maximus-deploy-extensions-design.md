# Maximus Deploy Capability Extensions — Design (Sub-project 2 of 3)

**Date:** 2026-06-16
**Status:** Design (self-driven; user delegated). Sub-project 2 of the strategy work.

## Context

Sub-project 1 shipped the strategy catalog. Two catalog strategies aren't fully executable yet: `spot_wide` uses a crude 60-bin approximation instead of a true −80/−90% range, and `token_side` (deploy a token you bought, single-side, above the active bin) has no entry point. This sub-project adds both as thin extensions over the existing chain layer.

Key finding from the chain code: **token-side deploy needs no new chain code.** `deployPosition` already accepts `amountBase` and asymmetric bins; deploying token-only is just `amountSol: 0`, `amountBase > 0`, `binsBelow: 0`, `binsAbove: N` (liquidity placed at/above the active bin = asks). So sub-project 2 is mostly a price-range→bins helper plus one new MCP tool.

## Scope

**In scope:**
- `computeBinRange` — a chain helper converting a price-range (`lowerPct`/`upperPct` around the active price) to `{ binsBelow, binsAbove }` via the SDK.
- `deploy_position` (MCP) accepts an optional `rangePctLower`/`rangePctUpper`; when present, it resolves to bins via `computeBinRange` (overriding `binsBelow`/`binsAbove`). Refines `spot_wide`.
- `deploy_token_side` (MCP) — deploy an already-held token, single-side above the active bin, with a SOL cost-basis for PnL. Marks `token_side` executable.
- Catalog updates: `spot_wide` gains a `rangePct` recipe; `token_side.executableNow = true`.

**Deferred:** bid-ask flip lifecycle (sub-project 3).

## Decisions (self-driven)

- **Range resolution lives in the MCP handler**, not the chain `deployPosition` — chain stays bins-based and unchanged; the handler calls `computeBinRange` and passes bins down. Keeps the money-path code stable.
- **`deploy_token_side` does NOT buy** — it deploys a token the harness already bought via `swap_token`. Composable; keeps each tool single-purpose. The harness passes the SOL it spent as `costSol` (→ stored as `deploy_amount_sol` so the guardian's PnL works).
- **No SOL `sizingGuard` on token-side** — it deploys no new SOL (the token was already bought; the buy was the harness's sized decision). A token position still gets a `quote_mint = SOL` row so the guardian manages it normally. (The guardian values the token via the active-bin price, as it already does.)
- **Range sign convention:** `rangePctLower` is negative (e.g. −85 = 85% below active), `rangePctUpper` ≥ 0. For a SOL single-side wide deploy, `rangePctUpper` is 0 (all bins below active).

## Architecture

```
deploy_position (MCP)
  └─ if rangePctLower/Upper given → computeBinRange(ctx, pool, lower, upper) → {binsBelow, binsAbove}
                                     (else use binsBelow/binsAbove as today)
  └─ sizingGuard (unchanged) → deployPosition(ctx, {...bins...})

deploy_token_side (MCP, new)
  └─ resolve bins (binsAbove or rangePctUpper) → deployPosition(ctx, {amountSol:0, amountBase, binsBelow:0, binsAbove})
  └─ on success: insertPosition(side=token, deploy_amount_sol = costSol) + recordDeploy + decision
```

## Components

### 1. `src/chain/range.ts` — `computeBinRange`

```ts
export interface BinRange { minBinId: number; maxBinId: number; binsBelow: number; binsAbove: number; }
export async function computeBinRange(ctx: ChainContext, poolAddress: string, lowerPct: number, upperPct: number): Promise<BinRange>;
```

Loads the pool, reads the active bin (`binId` + human `price`) and `lbPair.binStep`. Target prices: `lowerPrice = price * (1 + lowerPct/100)`, `upperPrice = price * (1 + upperPct/100)`. Bin ids via the SDK static `getBinIdFromPrice(targetPrice, binStep, roundDown)` (`roundDown=true` for lower, `false` for upper — same convention meridian uses). `binsBelow = max(0, activeBin - minBinId)`, `binsAbove = max(0, maxBinId - activeBin)`. Returns all four. Pure aside from the two SDK reads; unit-tested with a fake SDK.

### 2. `deploy_position` range resolution (MCP, `src/mcp/tools.ts`)

Add optional `rangePctLower: z.number().optional()`, `rangePctUpper: z.number().optional()` to the schema. In the handler, after the sizing guard passes and before calling `deployPosition`: if both `rangePctLower` and `rangePctUpper` are provided, call `computeBinRange` and use its `binsBelow`/`binsAbove`; otherwise use the literal `binsBelow`/`binsAbove` args. Everything else (guard, insert, decision) unchanged. The stored `deploy_params` records whichever bins were actually used (so the guardian's rebalance re-centers correctly).

### 3. `deploy_token_side` (MCP, new)

Input: `{ poolAddress, baseMint, amountBase, costSol, binsAbove?, rangePctUpper?, reason? }`. Runs under the shared mutex. Resolves bins (default `binsAbove: 20`, `binsBelow: 0`; or `computeBinRange(…, 0, rangePctUpper)` when `rangePctUpper` given → use its `binsAbove`). Calls `deployPosition(ctx, { poolAddress, strategy: "spot", amountSol: 0, amountBase, binsBelow: 0, binsAbove })`. On success + `!dryRun`: `insertPosition` with `base_mint = baseMint`, `quote_mint = SOL_MINT`, `deploy_amount_sol = costSol`, `deploy_params = { side: "token", binsAbove, amountBase, costSol }`; `recordDeploy`; append an `actor: "harness"` decision. Returns the deploy result. No `sizingGuard` (no new SOL).

### 4. Catalog updates (`src/strategy/catalog.ts`)

- `spot_wide.range` gains `rangePct: { lowerPct: -85, upperPct: 0 }` (documented as the true range the harness should pass to `deploy_position`); keep `binsBelow: 60` as the fallback. Add an optional `rangePct?` field to `RangeRecipe`.
- `token_side.executableNow = true`.

## Data flow

- spot_wide: harness reads `get_strategies` → sees `spot_wide.range.rangePct {lowerPct:-85, upperPct:0}` → calls `deploy_position` with `rangePctLower:-85, rangePctUpper:0` → handler resolves to bins → deploys.
- token_side: harness `swap_token` (SOL→token, notes amountOut + SOL spent) → `deploy_token_side { poolAddress, baseMint, amountBase: amountOut, costSol: solSpent, binsAbove: 25 }` → token deployed above active → guardian manages.

## Error handling

- `computeBinRange` throws only on SDK/RPC failure; the `deploy_position` handler is already inside a try-free `runExclusive` that returns the chain result — wrap the `computeBinRange` call so a failure returns `{ success: false, error }` rather than throwing out (consistent with the deploy money-path).
- `deploy_token_side` mirrors `deploy_position`'s structure: chain errors come back as `{ success: false }` from `deployPosition`; the handler never throws.
- Invalid range (lower ≥ upper, or NaN pct) → `{ success: false, error }` before any chain call.

## Testing

- `computeBinRange`: fake SDK with `getActiveBin` + `getBinIdFromPrice`; assert −85/0 yields the expected `binsBelow` (and 0 `binsAbove`), a symmetric range yields both, and `roundDown` direction is right.
- `deploy_position` range path: when `rangePctLower/Upper` given, `computeBinRange` is used and its bins reach `deployPosition`; literal bins still work when range omitted; invalid range rejected.
- `deploy_token_side`: deploys with `amountSol:0` + `amountBase`, inserts a `side:"token"` position with `deploy_amount_sol = costSol`, logs a harness decision; dry-run logs but doesn't insert; chain failure returns `{success:false}` and inserts nothing.
- catalog: `token_side.executableNow === true`; `spot_wide.range.rangePct` present.

## Open questions

None blocking. Real-RPC validation of single-side token deploy (bin placement, partial-fill behavior) is part of the eventual live `DRY_RUN=false` smoke test, not unit-testable here.
