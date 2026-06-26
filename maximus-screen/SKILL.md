---
name: maximus-screen
description: Screen and deploy Meteora DLMM LP positions — discover pools, run safety gates with GMGN, check smart-money conviction, evaluate narrative, and deploy ready pools. Use when asked to screen for new positions, find pools, or run the Maximus screening cycle.
category: web3
---

Procedural skill for Maximus pool screening and deployment. Drives `mcp_maximus_dlmm_*` MCP tools.

**This is the DECISION layer.** You decide which pools qualify; the guardian handles risk management post-deploy. Discovers candidate pools → runs multi-gate safety checks (Maximus filters → GMGN safety → narrative) with smart-money as an **advisory** signal → maps finalists to strategies → deploys when ALL hard gates clear.

## Prerequisites

- **MCP server `maximus`** configured and running.
- **`gmgn-cli`** on PATH (`GMGN_API_KEY` in `~/.config/gmgn/.env`). The MCP server uses this under the hood.
- **Headless (cron) mode:** runner MUST pass `-t maximus-dlmm`. Without it, the MCP tools will fail to load.
- **`maxWalletFraction` (0.75)** is enforced by `deploy_position` against TOTAL wallet balance. Check `get_wallet_balance` first; if deploying multiple positions in a session, compute cumulative capacity.
- Do NOT use `gmgn-swap`, `gmgn-cooking`, or `gmgn-portfolio` — execution stays with Maximus.

## Constants (do not deviate)

- **Fixed position size: 0.8 SOL per position.** If `freeSol < 0.8` → log "insufficient capital" and STOP. Never deploy smaller amounts, never use `get_sizing` for position size.
- **MCP prefix: `mcp_maximus_dlmm_`.** Claude skills use bare names; Hermes MCP requires the full prefix.
- **No memory files** — don't read/write `maximus/*.md`. Deploy reason goes in the `reason` field of `deploy_position`.

## Setup (Every Run)

Verify the MCP server is loaded correctly and you have access to `mcp_maximus_dlmm_*` tools.

## Core Workflow (Execute in Order)

### 1. Fetch Context & Candidates

You MUST gather context and raw pool candidates manually. There is no consolidated endpoint.

```bash
mcp_maximus_dlmm_get_wallet_balance {}
mcp_maximus_dlmm_get_config {}
mcp_maximus_dlmm_fetch_eligible_pools {limit: 20}
```

Check `solBalance` from the wallet.
**If `solBalance < 0.8` → STOP.** Deploy nothing.

The `fetch_eligible_pools` tool returns an unfiltered list of eligible pools sorted by volume. YOU must evaluate them manually. Look for healthy volume and liquidity.

### 2. Gate: Pool Age Heuristic

**minEntryVol24hUsd ($50K) trap:** pools < 24h old structurally fail the 24h check because they don't HAVE 24h of data. For fresh pools, rely on `minEntryVol1hUsd ($2K)` + yield (see Step 10a).

**Stale pool symptoms (skip or blacklist):**
- Same pool recurring across days without volume breakout → if >7 days old, blacklist:

```bash
mcp_maximus_dlmm_blacklist_add {mint: "<token_mint>", reason: "<pool_name> - age X days, stagnant"}
```

### 3. PVP Check (if flagged)

If `candidate.pvpRisk === "high"`:
```bash
mcp_maximus_dlmm_get_token_info {query: "<candidate.pvpRivalMint>"}
```
Skip only if the rival is clearly dominant or both are copycats. Flag is advisory — a dominant token with a dead rival can still pass.

### 4. Regime Classification
- **Ranging** — price stable, sideways
- **Trending-up** — sustained upward momentum

Drop tokens with no real demand (dead volume, flat price).

### 5. Safety Gate (Top 3-4 Survivors) — MANDATORY

For each finalist, run the security evaluation tool:
```bash
mcp_maximus_dlmm_evaluate_token_security {mint: "<token_mint>"}
```

Check the `isSafe` boolean in the result.
**Reject if `isSafe` is false.** The tool automatically checks for honeypots, rug ratio, open source status, liquidity, top 10 holders, creator holdings, and bot holders rate.

**Bot holders gate is HARD (not advisory)**. The tool enforces this programmatically. GMGN safety overrides yield — a high `feeTvl` on a ruggable or bot-dominated token is a trap.

### 6. Smart-Money Advisory (NOT a Blocking Gate)

```bash
mcp_maximus_dlmm_evaluate_smart_money {mint: "<token_mint>"}
```

SM conviction informs deployment decisions (sizing conservatism, bin range, strategy) but does NOT block. A pool with zero active SM can still deploy if safety, economics, and narrative are strong.

The tool will return `activeCount`, `exitRate`, and `advisoryTiers` ("normal_deploy", "conservative", or "high_risk"). 
Use these metrics to decide on conservatism. When SM exit is high (>= 70%), require stronger fundamentals — never override on narrative alone.

### 7. Narrative Deep-Read (Top 1-2 Finalists Only)

Cross-check THREE sources:
```bash
# Web search for fresh narrative (use web_search tool)
mcp_maximus_dlmm_get_token_narrative {mint: "<token_mint>"}
mcp_maximus_dlmm_get_token_info {query: "<token_mint>"}   # price-change windows for momentum
```
If sources disagree (web hype but GMGN shows dumping) → trust on-chain/safety signal, skip. Real, durable narrative beats pump noise.

### 8. Map to Strategy

Map each finalist to a DLMM `StrategyType` (`spot`, `curve`, or `bid_ask`) and determine your `binsBelow` and `binsAbove`.

| Regime | Suggested Strategy | Range Notes |
|--------|-------------------|-------------|
| Dumping | `spot` | Conservative range (e.g. `binsBelow: 15, binsAbove: 2`). Catch pullback bounces, avoid buying the local peak. |
| Ranging | `spot` | Balanced split around the active bin (e.g. `binsBelow: 10, binsAbove: 10`). |
| Trending-up | `spot` or `bid_ask` | Consider `bid_ask` for wide pumps to distribute liquidity across the trend. |

**CRITICAL:** For high-volatility adjustments, stable-yield options, and bin width sizing based on capital, see `references/strategy-mapping.md`.

**Always verify pool matching:** the `poolAddress` passed to `deploy_position` MUST exactly match the pool you screened/checked. Never evaluate pool A and deploy on pool B.

### 9. Check Active Bin Before Deploy

**ALWAYS** check the active bin (user expects to see it before every deploy):
```
mcp_maximus_dlmm_get_active_bin {poolAddress: "<pool>"}
```
Use it to center the range around the active bin (not blindly use suggested bins), verify price hasn't moved since screening, and decide range width (if active bin is deep negative, -600+, consider skipping or going wider).

### 10. Deploy Decision

#### 10a. Check Entry Economics

You MUST evaluate the pool's entry readiness using live metrics:
```
mcp_maximus_dlmm_get_pool_metrics {pool: "<pool_address>"}
```
This returns `isEconomicsReady`, `yieldPct`, and trigger pass status. The tool automatically evaluates if the pool passes the 24h volume and yield criteria, or if it's a fresh pool that passes the 1h trigger and yield criteria.

**Deploy only when `isEconomicsReady` is true.**

#### 10b. Deploy If Ready

```
mcp_maximus_dlmm_deploy_position {
  poolAddress: "<pool>", baseMint: "<token_mint>", amountSol: 0.8,
  mcap: <market_cap>, strategy: "<spot|curve|bid_ask>",
  binsBelow: <n>, binsAbove: <n>, reason: "<thesis_summary>"
}
```
For token-only liquidity (already holding), use `deploy_token_side {poolAddress, baseMint, amountBase, costSol, binsAbove, reason}`.

#### 10c. Skip If Too Thin

If safe + good thesis but `deployReady: false` → do NOT deploy. Next cycle re-evaluates; persistently thin pools may eventually wake up.

## Run (Agent Path)

```
1. mcp_maximus_dlmm_get_wallet_balance {}, mcp_maximus_dlmm_get_config {}, mcp_maximus_dlmm_fetch_eligible_pools {limit: 20}
2. solBalance < 0.8? → STOP
3. For each candidate: gates 2-7 (using MCP evaluate_token_security and evaluate_smart_money)
4. Survivors: map strategy + mcp_maximus_dlmm_get_pool_metrics {pool}
5. Check `isEconomicsReady`. Deploy if true.
```

### Headless via `hermes chat -Q`

- **MUST pass `-t maximus-dlmm`** — MCP tools are NOT auto-loaded in quiet headless mode; `-t` selects the toolset by the MCP server key in `config.yaml` (`mcp_servers.maximus-dlmm`).
- Prompt must say "no interactive conversation" (output → Telegram) and remind about the `mcp_maximus_dlmm_*` prefix (headless agents default to bare names otherwise).

## Hard Rules

1. **ALL HARD gates must pass** — Maximus discovery → GMGN safety → economics → entry trigger. One hard red flag = skip. SM conviction is advisory; **bot holders > 15% GMGN / > 8% Jupiter is HARD — skip immediately, no override.**
2. **Fixed 0.8 SOL per position** (`amountSol: 0.8`). < 0.8 balance → deploy nothing.
3. **One position per pool** — diversify across uncorrelated tokens.
4. **Never deploy into held/cooldown/blacklisted** — `screen_pools` excludes these.
5. **No-trade is common** — most runs deploy nothing. That's correct.

## References (load on demand)

- `references/safety-gates.md` — bot-holder HARD gate, GMGN-vs-Jupiter scale mismatch, programmatic enforcement.
- `references/smart-money.md` — SM exit-rate table, historical evidence, accumulation-vs-stale distinction.
- `references/strategy-mapping.md` — strategy-by-regime table, 9a-9e sub-sections (high/low-vol pools, TVL floor, multiple pools, minBins capital pitfall), bin-selection logic.
- `references/troubleshooting.md` — symptom/cause/fix table including update_screening_config number-coercion workaround.

## Gotchas

- **You are fully autonomous** — there is no consolidated `screening_context`. You must pull balances, configs, and pools separately.
- **GMGN integrated via MCP** — Use the `mcp_maximus_dlmm_evaluate_token_security` and `mcp_maximus_dlmm_evaluate_smart_money` tools. Do not use bash commands.
- **Economics gate is hard** — don't deploy a losing-economics position even if safe.
- **Use MCP tools directly for verification** — don't construct curl/Python workarounds to hit the MCP HTTP endpoint manually (auth/header/SSE issues). The MCP tools are wired and authenticated.
- **Config changes while positions are open** can trigger immediate guardian action — changing `slPct`/`takeProfitPct`/`trailingActivationPct` past a live position's current value closes it on the next cycle (~10s). **Check open positions before changing exit thresholds.**
- **SM is advisory, not blocking** (Jun 25 2026) — historical evidence (GTAVI -100% at 77% exit) remains documented as risk context, not a hard rule.
