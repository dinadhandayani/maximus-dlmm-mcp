# Strategy recipes (harness-side knowledge)

Maximus has **no strategy catalog in code**. On-chain, Meteora DLMM supports
exactly three liquidity-distribution algorithms — `spot`, `curve`, `bid_ask`
(`src/chain/lifecycleHelpers.ts`, `StrategyName`). Everything below is a
**deploy recipe** = a starting `{binsBelow, binsAbove, rangePct}` shape plus the
entry thesis that motivates it. The harness (the LLM brain) picks one, adjusts
per pool volatility, and calls `deploy_position` / `deploy_token_side` with raw
numbers. Maximus does not validate the label — it only enforces `sizingGuard`.

These recipes used to live in `src/strategy/catalog.ts`; they were removed
because the catalog was decoupled from the money-path (deploy routing reads
`StrategyName`, not the catalog id) and had drifted into ghost state (see
"Abandoned" below). The domain knowledge is preserved here.

## Recipes

All single-side SOL unless noted. `rangePct` (lowerPct/upperPct) is the
preferred input — it resolves to true price coverage via `computeBinRange`,
independent of binStep. `binsBelow/Above` is the fallback when the active-bin
price can't be read.

### tight_range_spot
- `side: sol`, `strategy: spot`, `binsBelow: 25`, `binsAbove: 0`
- Thesis: token pumping; single-side SOL bids just below active.
- Entry: priceChangePct >= 0, passes `check_entry` (24h-vol floor + size-diluted
  daily fee-yield hurdle), good narrative.
- Risk: out of range fast if it keeps climbing. At binStep 25 this covers only
  ~6% drop — scale `binsBelow` up with volatility for thin binStep pools.

### spot_on_dump
- `side: sol`, `strategy: spot`, `binsBelow: 30`, `binsAbove: 0`
- Thesis: buy a healthy dump (top holder selling); must retrace.
- Entry: priceChangePct <= -30% / 5m, passes `check_entry`.
- Risk: accumulating a falling token if it keeps dumping.

### retrace_bid_ask
- `side: sol`, `strategy: bid_ask`, `binsBelow: 20`, `binsAbove: 0`
- Thesis: bid-ask tight range on a pump; concentrated, whipsaws fees.
- Entry: priceChangePct >= 0.
- Risk: sharp moves whipsaw.

### spot_wide (evil-panda)
- `side: sol`, `strategy: spot`, `rangePct: { lowerPct: -85, upperPct: 0 }`
  (`binsBelow: 60` fallback)
- Thesis: big-size wide play, mcap-capped by `sizingGuard` (<=40 SOL under 1M
  mcap).
- Entry: priceChangePct >= 0.
- Risk: capital-heavy; wide ranges accrue slower.

### token_side
- `side: token`, `strategy: spot`, `binsBelow: 0`, `binsAbove: 25`
- Thesis: runner at bottom, or dumped 50-70% with a healthy community. Holds
  the token (bought first via swap), so directional risk on top of LP.
- Deploy via the `deploy_token_side` tool (separate path: `amountBase` + `costSol`).
- Risk: directional exposure to the base token.

## Abandoned: bid_ask_flip

A managed multi-leg flip lifecycle (`deploy_flip` → SOL bids below → flip to
token asks above → flip back) was specified
(`docs/superpowers/specs/2026-06-16-maximus-flip-lifecycle-design.md`) and
shipped once, then removed. The spec, plan, and `closed-log.md` still reference
it. **No `flip.ts` exists, no `deploy_flip` tool is registered, and no managed
position path remains.** Treat any DB row labeled `strategy: bid_ask_flip` as
historical only — the guardian manages it via the standard rules
(STOP_LOSS / TRAILING_TP / OUT_OF_RANGE / LOW_YIELD), not a flip state machine.

If flip is ever revived, re-spec it against the current rule engine rather than
resurrecting the old design.
