# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What Maximus is

Maximus manages Meteora **DLMM** liquidity-provider positions on Solana. It is a single long-running daemon that exposes an **MCP tool surface** plus a deterministic **24/7 background guardian**. TypeScript / Node ESM.

**There is no LLM inside Maximus.** The "brain" lives in an external agent harness that calls Maximus's MCP tools. Maximus does two things:
1. Serves MCP tools (read/research + write/execute) over HTTP for the harness to drive.
2. Runs the guardian — a timer loop that executes on-chain DIRECTLY (no LLM, no human) on pure rules: STOP_LOSS, TRAILING_TP, OUT_OF_RANGE→close, OOR_ALL_QUOTE/BASE, LOW_YIELD, cooldowns. The guardian is **exit-only**: it CLOSEs or STAYs, never opens or re-centers. Re-entry after an OOR close is the harness's job (via the `deploy_position` MCP tool).

Strategy *selection* is the harness's job. Maximus exposes a strategy knowledge catalog + signals and enforces ONE hard rule: size caps (`sizingGuard`).

## Commands

```bash
npm run build        # tsc → dist/
npm test             # vitest run (all tests)
npm run test:watch   # vitest watch
npm run typecheck    # tsc --noEmit on src AND test (tsconfig.test.json)
npm start            # node dist/daemon.js — run after build
npx vitest run test/guardian/flip.test.ts          # single file
npx vitest run -t "name of test"                   # single test by name
```

`postinstall` runs `scripts/patch-anchor.js` — required. The `@meteora-ag/dlmm` / `@coral-xyz/anchor` deps have bare directory imports that break Node ESM (Node 24+); the patch rewrites them. If DLMM import errors appear after `npm install`, re-run `node scripts/patch-anchor.js`.

## Money-safety invariants (do not regress these)

This code signs real Solana transactions. Every change near chain/guardian/mcp must preserve:
- **One shared tx mutex** serializes ALL signing — guardian loop and MCP write tools share the same `Mutex` (the daemon composition root wires it). Never sign concurrently. The mutex is non-reentrant.
- **`DRY_RUN` is fail-safe**: defaults true; only the literal string `"false"` goes live. Every signing path is dry-run-guarded (logs, does not mutate).
- **`PAPER` mode** (`PAPER=true`): never signs (implies dry-run) but DOES persist positions/snapshots/decisions and SIMULATES position value (`src/guardian/paper.ts`, price-tracked via `betaFor`), so the full guardian lifecycle runs and produces data. Gating is centralized in `persistsState(ctx) = !ctx.dryRun || ctx.paper` — use it, never re-check `!ctx.dryRun` directly for DB writes. Paper deploys get a synthetic `paper-` position id and store `deployPriceSol` in `deploy_params`. Pure dry-run (no paper) records nothing but the harness decision log, so the guardian sees no positions.
- **Fail-safe on bad data**: NaN/Infinity/missing price must never produce a silent STAY that liquidates. Rule engine returns safe decisions; guardian SKIPS base-heavy positions when price is unresolved (a `getActiveBin` failure must NOT yield price 0 → false stop-loss). This exact bug was caught in review — keep the skip.
- Chain ops return `{ success: false, error }` on throw — the guardian must never crash the loop.
- Auto-swap on close is capped to the **freed balance delta**, never the whole wallet. Flip redeploy uses only the freed delta too. `claim_fees` likewise auto-swaps the claimed base fee → SOL — capped to the freed delta, best-effort (a swap failure never fails the claim), dry-run no-op, and gated by a `minSwapSol` dust threshold (valued via the pool active-bin price); `skipSwap` opts out.
- Deploy does a **bin-array rent preflight** and refuses non-refundable rent.
- Auth is **fail-closed**: placeholder tokens (e.g. `change-me`) are refused at startup.
- `update_config` is per-key type-validated — a string written into a numeric key once silently disabled stop-loss. Keep the type checks.

## Architecture (data flow)

External harness → MCP tools → `src/chain/*` (on-chain) + `src/db/*` (state). Guardian loop reads state + chain, applies rules, executes.

```
src/daemon.ts        Composition root: one mutex shared by guardian + MCP writes; starts guardian timer + HTTP MCP server. main() = `npm start` entrypoint.
src/config/env.ts    loadEnv — env keys below.
src/chain/           Anti-corruption boundary over the DLMM SDK.
  context.ts           ChainContext: injectable sdk/fetch/connection/sendTx. ALL chain code takes this — tests inject mocks, never sign.
  activeBin, balances, positions   reads (active bin, wallet balances w/ Helius+RPC fallback, on-chain position state + currentValueSol; NO pnl here)
  deploy, close, claim, swap       lifecycle (deploy std ≤69 bins / wide >69 chunked; close removeLiquidity→close + base→SOL swap; Jupiter swap)
  range.ts             computeBinRange — price % → bin ids via SDK
  lifecycleHelpers.ts
src/db/              better-sqlite3 (NOT JSON files). schema.ts + 9 tables; repos/ per table.
  Tables: positions, snapshots, decisions, pool_memory, cooldowns, config, token_blacklist, dev_blocklist, watchlist
src/screening/       discoverPools (Meteora API) → rejectReason (pure hard filters) → scoreCandidate → screenPools (the screen_pools tool). context.ts = buildScreeningContext cron prefetch (wallet + sizing + gates + shortlist + suggestedBins + pvpRisk + indicators advisory). token.ts = Jupiter research. feeMetrics = LOW_YIELD signal. pvp.ts = PVP symbol-conflict advisory flag on shortlist. candles.ts = GeckoTerminal OHLCV fetch (cached). indicators.ts = local RSI/Supertrend/Bollinger/Fibonacci + 8 entry presets.
src/guardian/        rules.ts (pure evaluateRules + deriveCooldown), state.ts (derivePositionState: pnl%, peak, OOR streak, minutesOpen), deps.ts (injectable chain ops), executor.ts (executeDecision under mutex), cycle.ts (runGuardianCycle: per-pool price resolver), scheduler.ts (non-overlapping interval), mutex.ts.
src/strategy/        sizing.ts (suggestSizing advisory + sizingGuard HARD cap), entry.ts (entryGate economics), bins.ts (suggestBins advisory volatility-scaled range, folded into screening_context), watchTrigger.ts (pure watchlist re-entry trigger). No strategy catalog in code — Meteora has 3 on-chain StrategyTypes (spot/curve/bid_ask, in chain/lifecycleHelpers.ts); deploy recipes live in docs/strategy-recipes.md for the harness.
src/mcp/             tools.ts (buildTools — 25 tools), server.ts (registerTools + StreamableHTTP, 401 gate, localhost-bound), auth.ts (checkBearer, fail-closed).
```

PnL uses the full-meridian identity, hybrid-sourced (`derivePositionState` in `state.ts`, not `chain/`). For **real** positions the guardian cycle batch-fetches per-pool deposit/withdraw/claimed-fee history from the Meteora `/pnl` API (`chain/depositHistory.ts`, sig+TTL cached in `realGuardianDeps`'s `getDepositHistory` closure, `depositCacheTtlSec` default 300, `paper-*` excluded): `pnl = currentValueSol + unclaimedFee + withdrawals + claimedFees − deposits`, over deposits. When the API is down / returns deposits ≤ 0, and always for **paper** positions, it falls back to a self-record path: `currentValueSol + unclaimedFee + claimed_fees_sol − deploy_amount_sol`, over `deploy_amount_sol`. The `claimed_fees_sol` column is folded in so a mid-life `claim_fees` (recorded by that MCP tool, live + non-paper only) never fabricates a loss. Meteora's *precomputed* pnl pct is deliberately ignored (stale → would falsely suppress exits). This `pnlPct` gates STOP_LOSS / TRAILING_TP. See `docs/superpowers/specs/2026-06-18-maximus-fullmeridian-pnl-design.md`.

## MCP tools (25)

Read/research: `screen_pools`, `list_positions`, `get_wallet_balance`, `get_active_bin`, `get_token_info`, `get_token_narrative`, `get_recent_decisions`, `get_config`, `get_screening_config`, `get_sizing`, `check_entry`.
Watchlist (pre-entry candidates): `watch_add`, `watch_remove`, `list_watch`, `check_watch`. Holds pools that passed token-safety but failed entry timing (too thin) so the harness can re-poll a short list on a tight cadence instead of re-running discovery. Each carries a short-window volume re-entry trigger (defaults to `minEntryVol1hUsd`). `check_watch` self-fetches TWO things from Meteora: the LIVE trigger-window volume (`getPoolVolume` at `triggerTimeframe`, default `"1h"`) for the trigger, AND the LIVE 24h vol/TVL/fees (`getPoolMetrics24h`) for the economics gate — the harness needs no external fetch. It evaluates the short-window volume trigger via pure `watchTrigger.ts`, and — when a position size is given — folds in the full `entryGate` economics (still 24h), returning `deployReady = triggered AND entry.ok` (one call replaces check_watch+check_entry). The trigger uses a short window (default 1h) for fast wake-up detection; the economics gate stays on 24h for stable rate. Size is passed as `positionSol` (the unit `get_sizing` returns; converted to USD internally via the live SOL/USD price from `getTokenInfo(SOL_MINT)`) or `positionUsd` directly. Pass `triggerVolUsd` to override the live trigger fetch and `vol24hUsd` to override the live economics fetch with manual numbers. Fail-safe: live-fetch failure or bad data → not triggered / not deploy-ready. Distinct from `pool_memory` (post-trade scorecard) and `cooldowns` (post-action throttle).
Config/lists: `update_config`, `update_screening_config`, `blacklist_add/remove`, `blocklist_add/remove`.

Two config stores: `update_config` edits `RuntimeConfig` (guardian/sizing knobs); `update_screening_config` edits `ScreeningConfig` (pool filter thresholds). Both persist in the `config` table — screening keys carry a `screening.` prefix so they never collide. `screen_pools` reads `getScreeningConfig` each call, so filter edits take effect immediately. Both update tools are per-key type-validated (anti-poison).
Write/execute (under mutex, log an `actor:"harness"` decision): `deploy_position`, `deploy_token_side`, `close_position`, `claim_fees`, `swap_token`.

Deploy takes a Meteora `StrategyType` (`spot` / `curve` / `bid_ask`) plus `binsBelow`/`binsAbove` or a `rangePct`. The DB `strategy` column is a free-text label (not validated against any catalog) — it is metadata for the audit log and learning layer, not a routing key. Recipe ideas for the harness live in `docs/strategy-recipes.md`.

## Conventions

- ESM throughout: relative imports use the `.js` extension (e.g. `./chain/context.js`) even for `.ts` sources.
- Pure functions for all decision logic (rules, scoring, sizing, state derivation) — fully unit-testable without chain/db. Side effects isolated to executors/repos.
- Tests mock the SDK via `ChainContext` injection (`test/helpers/chain.ts`). No test signs a real tx or hits a network.
- Node 26 env: `better-sqlite3` pinned `^12`, `@types/node` `^22`.

## Env vars (`.env`, see `.env.example`)

`WALLET_PRIVATE_KEY`, `RPC_URL`, `HELIUS_API_KEY`, `JUPITER_API_KEY`, `MCP_PORT` (8080), `MCP_AUTH_TOKEN` (must NOT be the placeholder), `DB_PATH`, `DRY_RUN` (default true), `LOG_LEVEL`.

## Workflow / design docs

Build was a documented sequence: brainstorm → spec (`docs/superpowers/specs/`) → plan (`docs/superpowers/plans/`) → subagent-driven TDD (fresh subagent per task + spec/quality review). Read the design spec `docs/superpowers/specs/2026-06-15-maximus-dlmm-mcp-design.md` for full rationale. Some logic is selectively ported from the `../meridian` reference (a 14.5k-line autonomous LLM DLMM agent).

## State / not-yet-done

Core build + all strategy work complete (~218 tests across 47 files, typecheck + build clean). Pending and requiring live/user action: real-RPC `DRY_RUN=true` end-to-end smoke test (unit tests mock the SDK); wire the external LLM harness to the MCP endpoint; flip-timing + hysteresis validation against real pools; v2 learning layer (perf data already recorded in `pool_memory`).
