# Maximus — DLMM LP Management System + MCP Server

**Date:** 2026-06-15
**Status:** Design approved (pending spec review)
**Reference:** `../meridian` (autonomous LLM DLMM LP agent — ported selectively)

## 1. Purpose

Maximus manages Meteora DLMM liquidity-provider positions on Solana. It is a single
long-running TypeScript daemon that:

1. Exposes an **MCP server** (the tool surface) consumed by an external agent harness.
   The harness holds the LLM "brain"; it screens pools and decides deploys/closes by
   calling Maximus tools. **Maximus itself contains no LLM.**
2. Runs a **deterministic background guardian** that protects open positions 24/7 —
   stop-loss, trailing take-profit, out-of-range rebalance, and cooldowns — executing
   on-chain directly with no LLM and no human in the loop.

The division of labour: the harness makes *discretionary* decisions (which pool, when to
enter); the guardian enforces *mechanical, rule-based* decisions (when to protect/exit an
already-open position). Both act through one shared core library and one execution lock.

## 2. Scope

**In scope (v1):**
- MCP server over HTTP/SSE, bearer-auth, localhost-bound by default.
- Core lib: DLMM position lifecycle, wallet, Jupiter swap, pool screening, token research.
- Guardian: deterministic rule engine + scheduler + on-chain executor.
- SQLite persistence.
- Performance data recording (so a v2 learning layer has data — but no auto-tuning yet).

**Deferred to v2:**
- Darwinian signal-weighting / lessons auto-tuning of the scoring formula.

**Out of scope (dropped from meridian):**
- LLM agent loop, prompt builder, HiveMind shared learning, Telegram bot, Discord listener.

## 3. Technology

- **Language/runtime:** TypeScript on Node.js 18+ (ESM). DLMM SDK and `@solana/web3.js` are
  JS-native, so no bridge is needed and ported logic transfers directly.
- **MCP:** official `@modelcontextprotocol/sdk` (TypeScript), HTTP/SSE transport.
- **State:** SQLite via `better-sqlite3` (synchronous, single file, transactional).
- **On-chain:** `@meteora-ag/dlmm`, `@solana/web3.js`, Jupiter Swap API.
- **Concurrency:** `async-mutex` for serializing transaction signing.
- **Process mgmt:** pm2 (single fork process).

## 4. Architecture

```
            ┌──────────── maximus daemon (single process) ────────────┐
 harness ──▶│  mcp/      HTTP+SSE MCP server (bearer auth)             │
 (LLM brain)│    │ calls                                               │
            │    ▼                                                     │
            │  core lib ◀──── guardian/ (interval timers, NO LLM)      │
            │    ├─ chain/     DLMM wrapper, wallet, Jupiter swap, RPC  │
            │    ├─ screening/ discovery, hard filters, scoring, tokens │
            │    └─ db/        SQLite (better-sqlite3)                  │
            │  one async-mutex serializes ALL signing/tx ops           │
            └──────────────────────────────────────────────────────────┘
```

The daemon is the only process. The MCP server and the guardian are two callers of the same
in-process core library, sharing the same mutex and the same SQLite connection. Because MCP
*stdio* servers are spawned per-client and die on disconnect, they cannot host a 24/7
guardian — hence HTTP/SSE transport on a persistent process.

## 5. Modules

Each module has one purpose, a typed interface, and explicit dependencies.

| Module | Purpose | Depends on |
|--------|---------|-----------|
| `db/` | SQLite schema + typed repositories. Persistence only. | — |
| `chain/` | DLMM lifecycle (deploy/close/claim/active-bin/pnl), wallet balances, Jupiter swap, RPC. On-chain I/O. 5-min pools cache + inflight dedup (ported pattern). | config |
| `screening/` | Pool discovery, hard filters (incl. active-cooldown exclusion), scoring formula, token research (info/holders/narrative). Read-only. | chain, db |
| `guardian/` | Rule engine (pure functions), scheduler (interval timers), on-chain executor. Deterministic management. | chain, db, config |
| `mcp/` | Tool definitions, handlers, HTTP/SSE transport, auth. Harness interface. | chain, screening, db, config |
| `config/` | Typed config load + validation; `.env` secrets. | — |
| `daemon.ts` | Wiring + boot: starts MCP HTTP server and guardian timers; constructs the shared mutex. | all |

## 6. MCP Tool Surface

All write tools acquire the execution mutex and append a row to `decisions`.

**Read / research**
- `list_positions` — open positions with live PnL/range status.
- `get_position` — single position detail.
- `get_wallet_balance` — SOL + token balances.
- `screen_pools` — discovery + hard filters + scoring → ranked candidate list. **Pools with an
  active cooldown (per `cooldowns` table) are excluded** before scoring, so the harness never
  sees a token currently on cooldown.
- `get_pool` — pool detail.
- `get_active_bin` — current active bin for a pool.
- `get_pool_memory` — per-pool deploy history, trend, cooldown status.
- `get_token_info` / `get_token_holders` / `get_token_narrative` — token research.
- `get_recent_decisions` — rolling decision log.

**Write / lifecycle**
- `deploy_position` — open a position (records deploy params for later rebalance).
- `close_position` — close + optional auto-swap base→SOL.
- `claim_fees` — claim accrued fees.
- `swap_token` — Jupiter swap.

**Config / state**
- `get_config` / `update_config` — guardian thresholds, screening filters, schedule.
- `blacklist_add` / `blacklist_remove` — token mint blacklist.
- `blocklist_add` / `blocklist_remove` — deployer wallet blocklist.

Tool inputs/outputs are validated with JSON Schema (zod) at the handler boundary.

## 7. Guardian Cycle (deterministic, no LLM)

Runs on a configurable interval (default ~1–2 min for stop-loss responsiveness):

1. Fetch open positions (force refresh) + active bin + PnL.
2. Snapshot each position to `snapshots` (rolling trend).
3. Evaluate rules per position (pure functions, in priority order):
   - **STOP_LOSS** — `pnl_pct ≤ slPct` → close.
   - **TRAILING_TP** — `peak_pnl − current_pnl ≥ trailingDropPct` → close, with a short
     re-check debounce before firing (avoids single-tick spikes).
   - **OUT_OF_RANGE** — `minutes_out_of_range ≥ oorWait` → **rebalance**: close, then redeploy
     around the new active bin using the position's stored deploy params (strategy, bin span,
     size). Subject to slippage guard and remaining-balance check; falls back to plain close
     if redeploy preconditions fail.
   - **LOW_YIELD** — `fee_per_tvl_24h < threshold` → close.
4. Apply post-action **cooldowns**: low-yield close → 4h pool cooldown; repeated OOR (≥3
   rebalances/closes) → 12h cooldown.
5. Execute the fired action on-chain under the mutex (close + auto-swap base→SOL + claim, or
   close+redeploy for rebalance).
6. Record outcome → `pool_memory` + `decisions` + performance row (for v2 learning).

Rule priority is fixed and deterministic: STOP_LOSS > TRAILING_TP > OUT_OF_RANGE > LOW_YIELD.
At most one action per position per cycle.

## 8. Data Model (SQLite)

- `positions` — active/closed positions, **including stored deploy params** (strategy, bin
  range, amounts) so the guardian can re-center on rebalance.
- `snapshots` — rolling per-position time series (PnL, active bin, range status, fees).
- `decisions` — rolling structured log (deploy/close/claim/rebalance/skip) with actor
  (`guardian` | `harness`), rationale, metrics.
- `pool_memory` — per-pool deploy history, aggregate win-rate / avg PnL, cooldown state.
- `cooldowns` — pool → expiry timestamp + reason.
- `config` — guardian thresholds, screening filters, schedule intervals, DRY_RUN.
- `token_blacklist` — mint → reason.
- `dev_blocklist` — deployer wallet → reason.

Performance rows are written on every close even in v1; the v2 learning layer reads them.

## 9. Concurrency & Safety

- **Single execution mutex** (`async-mutex`) serializes every transaction-signing path —
  guardian and MCP write tools share it. No two signed txs run concurrently.
- **Per-position action lock** — prevents a double-close when the guardian fires while the
  harness is also closing the same position; first acquirer wins, second sees position gone.
- **`DRY_RUN` mode** — skips all signing; every on-chain path has a dry-run branch.
- **MCP auth** — the HTTP MCP surface controls a funded wallet, so it requires a bearer token
  and binds to localhost by default; remote exposure is opt-in via config.
- **Input sanitation** — text persisted to SQLite is stripped of control characters before
  storage (ported guard).

## 10. Configuration & Secrets

- `.env` (gitignored): `WALLET_PRIVATE_KEY`, `RPC_URL`, optional `HELIUS_API_KEY` /
  `JUPITER_API_KEY`, `MCP_PORT`, `MCP_AUTH_TOKEN`, `DRY_RUN`, `LOG_LEVEL`. No LLM keys.
- Runtime config in the `config` table: guardian thresholds (slPct, trailingDropPct, oorWait,
  lowYieldThreshold, rebalance slippage), screening hard filters + scoring weights, schedule
  intervals. Mutated via `update_config`.

## 11. Testing

- **Rule engine** — exhaustive unit tests on the pure functions (snapshot → action). This is
  the safety-critical core; highest coverage here. Covers priority ordering, debounce, OOR
  rebalance fallback-to-close, cooldown derivation.
- **Scoring / filters** — unit tests on the screening formula and hard filters.
- **Chain ops** — integration tests via `DRY_RUN` and a mocked DLMM SDK; redeploy/rebalance
  precondition logic verified without real txs.
- **MCP** — tool schema validation + handler tests with a mocked core lib.
- **Concurrency** — test that mutex + per-position lock prevent double-close under simulated
  guardian/harness contention.

## 12. Ported vs Dropped (from meridian)

**Port (adapt to TS + SQLite):** DLMM SDK wrapper + cache/inflight-dedup pattern, screening
hard filters + scoring formula, token research integrations, deterministic close-rule logic,
pool-memory trend + cooldown logic.

**Drop:** LLM agent loop (`agent.js`), prompt builder, HiveMind, Telegram, Discord listener,
signal-weights/lessons (data recorded for v2, logic deferred).

## 13. Open Questions

None blocking. v2 will revisit the learning/auto-tuning layer once real performance data
accumulates in SQLite.
