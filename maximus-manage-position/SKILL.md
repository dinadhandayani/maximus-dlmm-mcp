---
name: maximus-manage-position
description: Manage Meteora DLMM LP positions — run position screening, check guardian decisions, close positions on thesis break/rug/regime drift. Use when asked to manage positions, check holdings, or run the Maximus guardian cycle.
category: web3
---

Procedural skill for Maximus position management. Uses the `mcp_maximus_dlmm_*` MCP tools as the driver — the workflow below calls them in sequence.

**This is the judgment layer on top of the guardian.** The guardian already handles stop-loss, trailing-TP, out-of-range CLOSE, and low-yield exit automatically. This skill handles:
- Thesis-break exits the guardian rules can't see
- Rug detection and early exit
- Regime-drift detection (clear + persistent only)

No memory file reads/writes. The guardian's `mcp_maximus_dlmm_get_recent_decisions` is the source of truth for history and cooldowns.

## Prerequisites

- **MCP server `maximus`** must be configured and running.

## Core Workflow (Every Run)

### 0. Quick Exit (No Positions)

First, check if there's anything to manage:

```
mcp_maximus_dlmm_list_positions
```

**If empty (no open positions):**

```
mcp_maximus_dlmm_get_recent_decisions {limit: 10}
mcp_maximus_dlmm_get_wallet_balance
```

Return a compact summary:
```
No open positions.

Wallet: X.X SOL (free capital)

Guardian Activity (last ~30 min):
- [any guardian actions from get_recent_decisions]
- [any auto-pruned watchlist entries]

Status: Capital free, ready for next screening cycle.
```

**STOP** — do not invoke the LLM. Return the summary above. This saves tokens when there's nothing to manage.

**If positions exist:** proceed to step 1.

---

### 0a. Quick Exit: Full Flat (Close All Positions)

**When user says "close all", "go flat", or "exit everything":**

This is a distinct pattern from individual position evaluation — the goal is speed, not analysis. Skip all per-position gates (safety, narrative, regime).

```
mcp_maximus_dlmm_list_positions
```

For each position, close in parallel (if MCP allows) or sequentially:

```
mcp_maximus_dlmm_close_position {
  positionAddress: "<addr>",
  poolAddress: "<pool_addr>",
  baseMint: "<mint>",
  reason: "<root_cause: market_sepi|regime_drift|user_request>"
}
```

After all closed, verify:

```
mcp_maximus_dlmm_get_wallet_balance
mcp_maximus_dlmm_list_positions   # confirm empty
```

Return: PnL per position + final wallet balance.

**Common triggers for full flat:**
- Market is dead / low activity (no volume, no trending pools)
- Regime change detected (memecoin winter, SOL trend reversal)
- User explicitly wants to step away from the market

**Verification after flat:**
- `mcp_maximus_dlmm_list_positions` must return `[]`
- `mcp_maximus_dlmm_get_wallet_balance` to confirm freed capital
- Report PnL per position + final SOL balance

### 0b. Quick Exit: Close Suspect Position

**When a specific pool address is mentioned and should be closed (e.g. stale pool appearing in screening from another harness):**

```
mcp_maximus_dlmm_get_pool_metrics {pool: "<addr>"}
```

If the pool matches stale-pool symptoms:
- Pool age > 7 days with declining volume trend
- Bot holders > 40% with no active SM
- Same pool repeatedly passing screening across multiple cycles

→ Close the position even if another harness deployed to it
→ Blacklist the mint to prevent re-discovery
→ Verify close via `list_positions`

**Verification:**
```
mcp_maximus_dlmm_list_positions      # confirm empty for that pool
mcp_maximus_dlmm_get_wallet_balance  # freed capital
```

**Example:** WORLDCUP-SOL — 43 days old, -38.85% volume decline, another harness deployed. Closed at -0.14% PnL and blacklisted.

### 0c. Quick Exit: Blacklist and Close

**When closing a position tied to a persistently bad pool:**

```
mcp_maximus_dlmm_close_position {
  positionAddress: "<addr>",
  poolAddress: "<pool>",
  baseMint: "<mint>",
  reason: "<pool_name> stale - age X days, volume declining"
}

mcp_maximus_dlmm_blacklist_add {
  mint: "<mint>",
  reason: "<pool_name> - why blacklisted"
}
```

Always verify: `mcp_maximus_dlmm_list_positions` should return empty for that pool.

### 1. For Each Open Position

Execute in order. Do not skip steps.

### 2. Check Guardian Decisions

```
mcp_maximus_dlmm_get_recent_decisions {limit: 20}
```

See what the guardian did since last run. Note:
- Forced exits (especially OUT_OF_RANGE closes) — these need re-entry via Screening if you still want exposure
- Cooldowns — positions blocked from re-entry

**HARD RULE:** Never fight the guardian. If it just acted on a position, respect it — no immediate reversal.

### 3. For Each Open Position

#### a. Safety Re-Check (suspicious positions)

Check token safety directly via MCP tools (do NOT skip this step):

```
mcp_maximus_dlmm_evaluate_token_security {mint: "<token_mint>"}
mcp_maximus_dlmm_evaluate_smart_money {mint: "<token_mint>"}
```

Close immediately if:
- Rug score jumped or token becomes unsafe (`isSafe: false`)
- Smart money conviction vanishes (zero active SM)
- Dev/bundler dumping (large sells from creator/bundler wallets)

```
mcp_maximus_dlmm_close_position {positionAddress: "<addr>", baseMint: "<mint>", reason: "rug detected"}
```

#### b. Narrative Check (positions moving oddly)

```
mcp_maximus_dlmm_get_token_narrative {mint: "<token_mint>"}
mcp_maximus_dlmm_get_active_bin {poolAddress: "<pool>"}
```

If the thesis has BROKEN (narrative dead, volume collapsed) and guardian hasn't acted:

```
mcp_maximus_dlmm_close_position {positionAddress: "<addr>", baseMint: "<mint>", reason: "thesis broke"}
```

**Remember the trailing floor:** A losing-but-thesis-broken position will NOT be trailing-closed by the guardian (default trailingMinExitPct = 0). This is where YOU cut it.

#### c. Regime-Drift Check (healthy token, wrong shape)

Only act on CLEAR, PERSISTENT drift — never noise. Token must still be healthy (passed steps a and b).

Detect when:
- Entry regime has flipped (ranging → trending, or vice versa)
- Chosen shape now works against position (e.g. tight_range_spot stuck OOR in a trend)

Confirm with:

```
mcp_maximus_dlmm_get_token_info {query: "<token_mint>"}
mcp_maximus_dlmm_get_active_bin {poolAddress: "<pool>"}
```

**HYSTERESIS (mandatory — prevents churn):**
1. On FIRST detection — do NOT close. Confirm drift is CLEAR, not noise (price outside bins for a sustained window, regime clearly flipped per `get_token_info` price changes).
2. On NEXT cycle (~30 min later) — if SAME drift still present, THEN close:
   ```
   mcp_maximus_dlmm_close_position {positionAddress: "<addr>", baseMint: "<mint>", reason: "regime drift"}
   ```
   Re-entry with a corrected strategy is Screening's job — Screening reads the same `get_recent_decisions`, so no local cooldown file is needed.

#### cc. Flat Near-Edge Close (prevent OOR lockup)

Optimize capital on small wallets by avoiding OOR wait timers.
Detect when:
- Position is in-range but near boundary (active bin within 15% of upper/lower bin limit).
- PnL is flat/positive (PnL >= 0% but below trailing activation floor).
- Price is stagnant (active bin unchanged for >=15 minutes).

If all conditions met, close immediately:
```
mcp_maximus_dlmm_close_position {positionAddress: "<addr>", baseMint: "<mint>", reason: "flat near-edge close"}
```

#### d. Re-Deploy Death Spiral

If a pool appears in decisions history with MULTIPLE DEPLOYS and NEGATIVE cumulative PnL (e.g. >=3 deploys with sumPnL < -20%) AND the guardian is currently holding a position in that pool AND the position is losing / OOR with thin volume, close on judgement. The pool has proven it cannot sustain a profitable position for Maximus's strategy.

Contrast with a healthy pool that simply hit stop-loss once — that's normal market noise.

#### e. Leave Healthy Positions

If healthy + in-range + earning → do nothing. Holding is the default.

#### f. Flat & Near-Edge Exit (Capital Efficiency)

Close manually if:
- Position is flat (PnL slightly positive/stagnant, no active bin movement for 15+ minutes).
- Price is near the edge of the range (within 5-10 bins of OOR).
- Why: Prevents capital lockup/waiting for the guardian's OOR wait timer (30-180 min). Free SOL immediately for the next screen cycle.

### 4. Claim Fees

Do NOT claim fees in this lane. Leave accrued fees in the position — claiming is disabled for this lane. (claim_fees may exist in the toolset; do not call it.)

### 5. Final Wallet Check

```
mcp_maximus_dlmm_get_wallet_balance
```

Log the final wallet state.

## Bash Cron Runner Pattern

This skill is designed to be invoked by `runner.sh` (a bash cron wrapper that uses `hermes chat -Q`). The runner pre-fetches state via direct MCP curl calls, gate-checks for no-positions, and only calls this skill when there's actual judgment work.

See `references/bash-cron-runner.md` for the full pattern including:
- `_getenv` helper to avoid security-system corruption on `.env` variables
- Direct MCP `curl` call with proper quoting
- SSE response parsing (`extract_text`)
- Gate-check that skips hermes entirely when no positions exist
- Telegram notification with chunked message delivery

## Run (Agent Path)

This skill is invoked by an agent following the workflow above.

**When user asks "manage my positions" or "check maximus":**

1. `mcp_maximus_dlmm_list_positions`
2. **If empty:** `mcp_maximus_dlmm_get_recent_decisions` + `mcp_maximus_dlmm_get_wallet_balance` → return compact summary, STOP (no LLM)
3. **If positions exist:** Proceed with per-position evaluation (safety, narrative, regime checks)
4. `mcp_maximus_dlmm_get_wallet_balance` (final state)

### Running Headless via `hermes chat -Q`

This skill's primary consumer is a cron `runner.sh` that invokes it via `hermes chat -Q` (headless). When doing so:

- **MUST pass `-t maximus-dlmm`** — MCP tools are NOT auto-loaded in quiet headless mode. The `-t` flag selects the toolset by the MCP server key in `config.yaml` (here: `mcp_servers.maximus-dlmm`). Without it, all `mcp_maximus_dlmm_*` calls will fail with "tool not found."
- **Prompt must say "no interactive conversation"** — output goes to Telegram, agent must not ask questions.
- **Prompt must remind about `mcp_maximus_dlmm_*` prefix** — headless agents default to bare tool names if not explicitly instructed.
- **Gate check happens BEFORE hermes call** — the runner pre-fetches `list_positions` via direct MCP curl. If empty, skip hermes entirely (0 tokens used).

See `references/bash-cron-runner.md` for the full runner pattern including gate-check, SSE parsing, and Telegram notification.

## Hard Rules

1. **Never fight the guardian** — if `mcp_maximus_dlmm_get_recent_decisions` shows recent action, respect it
2. **No redeployment here** — capital recycling is Screening's job
3. **No memory files** — don't read or write `maximus/*.md`. History lives in `get_recent_decisions`
4. **When unsure, do nothing** — holding healthy positions is the default

## Gotchas

- **MCP tool prefix is `mcp_maximus_dlmm_`** — Claude skills use bare names (`list_positions`, `close_position`) but Hermes MCP tools require the full `mcp_maximus_dlmm_*` prefix. Always use the Hermes prefix, NOT the Claude bare name. When porting from `~/.claude/skills/`, scan every tool reference.
- **Trailing floor default = 0** — guardian won't cut losers at a loss. You must act on thesis-break.
- **Shape is fixed** — can't edit strategy in-place. Change = close + redeploy (with appropriate strategy).
- **OOR close ≠ loss** — guardian closed OOR to preserve value. Re-entry is Screening's job.
- **Post-stop-loss bounce assessment** — After a STOP_LOSS close, the operator may ask "should we redeploy?" Evaluate bounce potential with these signals:
  - **Active bin depth** (`get_active_bin`): bin ID far negative (e.g. -600+) = deep dump, bounce less likely without catalyst
  - **Narrative catalyst** (`get_token_narrative`): is there an external trigger (Elon tweet, partnership, event) that could reignite? Narrative-dependent tokens (Elon, political) bounce on news, not on fundamentals
  - **Community health**: holders > 2000 + organic > 70 = community still alive. Holders dropping = distribution
  - **Bot holder %**: > 25% bot = bounce may be artificial
  - **Pool age**: pump.fun tokens < 7 days old are in distribution phase — bounce odds lower
  - **Decision**: If no clear catalyst + deep active bin + high bot % → skip. If narrative alive + community intact + moderate bin depth → small recovery deploy (0.3 SOL) with tight range
  - **Alternative recovery path**: Screen for OTHER pools via `mcp_maximus_dlmm_fetch_eligible_pools` instead of redeploying into the same failed pool. Filter DLMM, sort by vol, check safety via `evaluate_token_security` + `evaluate_smart_money`. Often better to deploy into a fresh pool with clean safety than chase a bounce.
  - **Tight range fee dynamics**: On low-TVL pools ($8-10K), tight ranges (8 bins) concentrate fees heavily — can yield +24.7% net even with token loss. See `references/tight-range-recovery.md` for case study and conditions.

- **Tight range fee dynamics (Jun 2026)** — Tight ranges (5b/3a = 8 bins) on low-TVL pools ($8-10K) with high volume ($150K+) concentrate fees heavily. StarMind example: 0.3 SOL deploy, 8-bin range, earned 0.118 SOL fee in minutes — net PnL was +24.7% despite -14.7% token loss. The fee/tvl ratio on thin pools is extremely high (69% in that case). **Caveat**: this works in one direction — if price moves against you, the tight range means OOR fast and you eat the loss before fees accumulate. Best for recovery plays where you expect a short-term bounce, not for swing holds.

- **maxWalletFraction deploy constraint** — `deploy_position` enforces `maxWalletFraction` (default 0.75) against the TOTAL wallet, not just free SOL. If you already have positions open, the remaining deployable amount is `walletBalance × 0.75 - alreadyDeployed`. Example: 1.268 SOL wallet, 0.3 SOL deployed → max new deploy = 1.268 × 0.75 - 0.3 = 0.651 SOL. A 0.7 SOL request will fail with "exceeds maxWalletFraction". **Always check `get_wallet_balance` before deploying to know the actual remaining capacity.**

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| Position won't close | Guardian just acted on it | Wait ~5 min, respect guardian decision |
| Same pool re-opens immediately | Screening re-entered too fast | Screening's call — it reads `get_recent_decisions` for cooldown context |
- **Position close fails (account not found) / DB desync** | User manually closed position on-chain | Manually update local SQLite database `/home/ubuntu/maximus-dlmm-mcp/maximus.db` table `positions` setting `status = "closed"` for that position ID. OR restart the `maximus-daemon` systemd service (`systemctl --user restart maximus-daemon`) to trigger boot-time `reconcileOrphanedPositions` which auto-resolves on-chain closed positions. |
- **OOR base fee valuation mismatch** | `impliedPriceSol` evaluates base price as `0` when `baseAmount` is `0` (OOR above), ignoring base fee values and under-reporting DB PnL. | Always cross-reference final PnL with the Meteora PnL API or cashflow (`withdrawals + fees - deposits`) for exact values, as the daemon's internal `pnlPct` log will under-report gains by the value of accrued base fees.
- **Accidental stop-loss on tick zero** | Freshly deployed positions with indexer lag or delayed deposit confirmation may return `currentValueSol = 0` on their first tick, triggering a false -100% STOP_LOSS exit. | Settle grace period configuration (`settleGraceMinutes`) must be set to allow values to settle on-chain before rules evaluate. On-chain PnL for these runs is actually 0% (only transaction fee/rent difference is lost). |
- **Quantitative Performance Benchmarks (Jun 2026)** | 69 real trades analysis: win rate is 57.97%, total return is -0.0722 SOL (mean -0.0010 SOL, std 0.0372 SOL). Sharpe is -0.0282, Sortino is -0.0216. Median return is +0.60% (small profit). Trailing TP holds the highest mean return (+6.58%) while Stop Loss holds the worst (-10.35%).
- **Drawdown and Volatility Sensitivity** | Max drawdown and PnL volatility are highly correlated (+0.825). Mitigating volatility (e.g., dynamic volatility-scaled trailing activation set at `1.5 * pool_volatility`) directly limits maximum drawdown. Entry metrics (deploy TVL, Volume, Yield) do not correlate with final trade profitability; exits are strictly path-dependent.
