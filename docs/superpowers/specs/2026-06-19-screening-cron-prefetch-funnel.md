# Screening cron prefetch funnel (token-frugal)

**Date:** 2026-06-19
**Status:** approved

## Problem

The screening lane runs the `maximus-screen` skill via the Hermes harness every
cron tick. The skill currently does everything inside the LLM: discovery
(`screen_pools`), GMGN token-safety + smart-money pulls, entry economics
(`check_entry`), then the judgement (safety/conviction/narrative/strategy) and
the writes (deploy / watch_add). Two problems:

1. **Token waste.** The deterministic data-gathering (steps 1–4 + the GMGN/
   economics fetches) is done by the LLM: it emits tool calls and re-reads the
   verbose JSON (one `screen_pools` page for 20 pools ≈ 12k tokens of raw JSON
   incl. 10-element `priceTrend` arrays; GMGN responses are larger). None of
   that needs an LLM — it's pure fetch + distill.
2. **No-candidate cycles still cost a full LLM run.** Most cycles end in "No
   deploy this cycle". The LLM is spun up, loads the skill, makes the discovery
   call, finds nothing, and exits — paying full freight for a null result.

## Decision

Split the lane into a deterministic **runner** (dumb prefetcher) and the LLM
**judge** (the rewritten `maximus-screen` skill).

- The runner gathers ALL data deterministically (Maximus reads + GMGN +
  `check_entry`), distills it into a compact CONTEXT BLOB, and invokes Hermes
  only when there is something to judge.
- The runner makes **exactly one** decision: *is the shortlist empty?* If empty
  → log "No deploy", notify, exit, **no LLM call (0 tokens)**. Otherwise it hands
  the blob to the LLM. The runner never gates/rejects individual pools — all
  safety/conviction/economics judgement stays in the LLM (so the runner can
  never wrongly reject a good pool).
- The LLM judges from the blob, calls `get_token_narrative` / `get_strategies` /
  `check_entry` (re-confirm at deploy size) and the write tools. It does **not**
  re-fetch `screen_pools` or GMGN.

### Settled choices

- **Prefetch scope:** Maximus reads (wallet/config/sizing/screen_pools) **and**
  GMGN (trending + smart-money holders) **and** `check_entry` economics. Max
  token savings.
- **Runner location:** a **separate folder** (mirrors the existing
  `meridian-hermes/cron/runner.sh` pattern), NOT the telegram bot. The bot stays
  a notifier; the runner pipes its final report to the bot for visibility.
- **Harness invocation:** `hermes chat` (NOT `claude -p`), quiet + skill-preload
  + pruned toolset:
  ```
  hermes chat -Q -s maximus-screen \
    -t deploy_position,deploy_token_side,check_entry,watch_add,get_strategies,get_token_narrative,blacklist_add,blocklist_add \
    -q "<CONTEXT BLOB>\n\nRun maximus-screen (judgement only)."
  ```
  `-Q` quiet → clean output to pipe to telegram. `-s` preloads the skill (no
  in-LLM load step). `-t` prunes the toolset to the 8 tools the judge needs
  (discovery + GMGN tools dropped from context → lighter prompt).

## Components

### 1. Maximus aggregator tool — `screening_context` (this repo)

One MCP read tool that returns wallet + sizing + active gate thresholds +
`screen_pools` shortlist in **one** call, already compact (drop `priceTrend`
array → keep `priceChangePct`; drop `score`; keep the fields the judge uses).
Replaces 4 separate read calls and trims the per-pool payload at the source.

Shape (illustrative):
```jsonc
{
  "wallet":   { "freeSol": 2.27 },
  "sizing":   { "perPositionSol": 0.30, "caps": { ... } },
  "gates":    { "minEntryVol24hUsd": 50000, "minEntryDailyYieldPct": 1.0, "slPct": -20, "oorWaitMin": 30 },
  "shortlist": [
    { "pool": "...", "baseMint": "...", "symbol": "Islands-SOL",
      "tvl": 14407, "vol": 3249, "feeTvl": 0.712, "volatility": 6.01,
      "binStep": 125, "mcap": 428438, "holders": 3757, "ageH": 149,
      "priceChangePct": 6.41, "warnings": false }
  ]
}
```
The tool reads `getScreeningConfig` each call (live threshold edits already take
effect). No write path; no signing; fits the existing read-tool pattern.

### 2. Cron runner (new, separate folder)

Pseudocode:
```
ctx = GET screening_context            # 1 MCP call
if ctx.shortlist is empty:
    report "No deploy this cycle"; notify telegram; exit 0   # NO LLM

for pool in ctx.shortlist:             # trending for ALL, NO gating
    pool.gmgn = gmgn-trending(pool.baseMint)            # safety + regime + SM count

for pool in top5_by_feeTvl(ctx.shortlist):   # heavier pulls only for top 5
    pool.smHold = gmgn-holders(pool.baseMint, --tag smart_degen)   # hold/exit
    pool.entry  = check_entry(pool, size=ctx.sizing.perPositionSol) # vol24h, dilutedYield, ok

blob = distill(ctx, pools)             # compact text/JSON (see skill INPUT spec)
out  = hermes chat -Q -s maximus-screen -t <8 tools> -q "<blob>\n\nRun maximus-screen (judgement only)."
notify telegram(out)
```
The runner speaks to Maximus via the MCP StreamableHTTP client (bearer token
from `.env`, `127.0.0.1:8080`), and to GMGN via the gmgn CLI. `check_entry` is a
Maximus read tool — call it deterministically here; the LLM re-confirms at its
exact deploy size before signing (anti-stale).

### 3. Skill rewrite — `maximus-screen` (DONE, 2026-06-19)

Rewritten to judgement-only: ROLE + INPUT (blob spec) + "TRUST THE BLOB, don't
re-fetch" + steps **1–7** (safety → conviction → narrative → strategy → route →
record → no-trade) + HARD RULES + PITFALLS. `bid_ask_flip` / `deploy_flip`
removed everywhere (strategy retired). Backup at `SKILL.md.bak`.

## Resolved (2026-06-19)

- **GMGN prefetch depth.** `gmgn-trending` for the WHOLE shortlist (1 call/token;
  doubles as safety + regime + SM count). The heavier `gmgn-holders` (hold/exit)
  + `check_entry` only for the **top 5 by feeTvl**. GMGN tools stay in the LLM
  toolset as a fallback if a finalist needs a deeper look.
- **Blob format.** Line-oriented **text** (token-frugal), not JSON.
- **Notify shape.** **Full report** to telegram every cycle (incl. no-deploy).

## Token savings (per cycle, rough)

| source                       | before        | after                |
|------------------------------|---------------|----------------------|
| screen_pools raw (20 pools)  | ~12k tok      | ~0.8k (distilled)    |
| GMGN raw JSON ×N             | large         | distilled numbers    |
| toolset schema in context    | all ~27 tools | 8 tools              |
| no-candidate cycle           | full LLM run  | **0 tokens**         |

## Rollout

Build and test the runner **manually** (run by hand, inspect the blob + the
Hermes output) before any scheduling. Do NOT add the crontab/timer entry as part
of the build — leave the cron **inactive** until the operator validates a few
manual runs and explicitly enables it.

## Non-goals

- No change to the guardian, the write-tool money paths, or sizingGuard.
- The runner does not decide deploy/watch/skip — judgement stays in the LLM.
- Watchlist / Management / Learning lanes unchanged (this spec is Screening
  only; the same prefetch pattern can be applied to them later if it pays off).

## Scope

New: `screening_context` MCP tool (+ tests) in this repo; a runner folder
(outside this repo). Done: `maximus-screen` SKILL + references + `agent-prompts.md`
flip cleanup.
