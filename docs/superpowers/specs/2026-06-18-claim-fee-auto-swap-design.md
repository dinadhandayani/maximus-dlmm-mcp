# Claim-Fee Auto-Swap Base → SOL (threshold-gated)

**Date:** 2026-06-18
**Status:** Approved design — ready for implementation plan

## Problem

`close.ts` auto-swaps a position's freed base token → SOL (capped to the freed
delta). `claimFees` does NOT: it claims fee X (base token) and fee Y (SOL) into the
wallet as-is, leaving the base-token fee sitting as an un-consolidated token.
Repeated claims on a base-heavy pool accumulate token dust the operator must
manually `swap_token` away.

## Goal

Make `claimFees` auto-swap the claimed base-token fee → SOL, mirroring `close`'s
auto-swap mechanics, but gated by a SOL-value threshold so tiny fee claims (dust)
are not swapped at a loss to Jupiter fees/slippage.

## Decisions (locked)

1. **Threshold min-swap.** Swap only when the freed base value in SOL ≥
   `minSwapSol` (new `RuntimeConfig` key, default `0.01`). Below → keep the token,
   record a skip reason.
2. **Mirror `close` exactly.** Swap lives in the `claimFees` chain op; capped to the
   measured freed delta (never the whole wallet); best-effort (a swap failure does
   not fail the claim); a `skipSwap` flag on the `claim_fees` tool (default
   auto-swap ON); dry-run / paper is a no-op (the existing `claimFees` dry-run
   early-return stays — no swap off-chain).
3. **Value via the DLMM pool, not a Jupiter pre-quote.** `claimFees` already builds
   the pool object; value the freed base as `freed × priceInSol` from the pool's
   active bin (`pool.getActiveBin()` + `fromPricePerLamport`, same as
   `getActiveBin.ts`). No extra oracle.

## Behavior (claimFees)

The existing flow — `if (ctx.dryRun) return {success,dryRun}` → create pool →
`getPosition` → `claimSwapFee` → send txs → `{success, claimed, txs}` — is kept.
After a successful live claim, append an auto-swap step modeled on `close.ts:47-99`:

```
willSwap = !args.skipSwap && args.baseMint && args.baseMint !== SOL_MINT
// measured only when willSwap:
baseBefore = wallet base balance BEFORE claim
... claim ...
baseAfter  = wallet base balance AFTER claim
freed = baseAfter - baseBefore                  // the base-token fee just claimed
if (freed > 0):
  priceInSol = pool.fromPricePerLamport(Number((await pool.getActiveBin()).price))
  freedSol   = freed * priceInSol
  if (freedSol >= (args.minSwapSol ?? 0)):
    swap = swapToken(ctx, { inputMint: baseMint, outputMint: SOL_MINT, amount: freed })
    if (swap.success) { result.autoSwapped = true; result.solReceived = swap.amountOut }
  else:
    result.swapSkipped = "below minSwapSol"
```

The whole auto-swap block is wrapped in `try/catch` — any failure (price read,
balance read, swap) sets `swapSkipped` and leaves the already-successful claim
intact. `baseBefore` is measured before `claimSwapFee` runs (as `close` measures it
before `removeLiquidity`).

## Components

### 1. `src/chain/claim.ts`

- `ClaimArgs` += `baseMint?: string`, `skipSwap?: boolean`, `minSwapSol?: number`.
- `ClaimResult` += `autoSwapped?: boolean`, `solReceived?: number`,
  `swapSkipped?: string`.
- Add the auto-swap block above. Imports: `SOL_MINT` (already), `getWalletBalances`
  from `./balances.js`, `swapToken` from `./swap.js` (mirror `close.ts`). Wallet
  token shape is `{ mint, amount }` (use `.amount`, as `close.ts` does).
- `claimSwapFee` returning zero txs (`claimed:false`) → no fee claimed → no swap.

### 2. `src/db/repos/config.ts`

- `RuntimeConfig` += `minSwapSol: number`; `DEFAULT_CONFIG` += `minSwapSol: 0.01`.
- Numeric key → `update_config` validates it generically (anti-poison) — no
  `tools.ts` change for validation.

### 3. `src/mcp/tools.ts` — `claim_fees` tool

- `inputSchema` += `skipSwap: z.boolean().optional()`.
- Call `claimFees(t.ctx, { positionAddress: posId, poolAddress: pool, baseMint:
  row?.base_mint, skipSwap: a.skipSwap as boolean | undefined, minSwapSol:
  cfg.minSwapSol })` — note this requires reading `cfg` (the handler already calls
  `getConfig`/has `persistsState`; add `const cfg = getConfig(t.db)` if not present)
  and the `row` (already fetched).
- The existing pre-claim `claimed_fees_sol` recording is UNCHANGED — it records the
  SOL-value of the fees at claim time; the swap only changes wallet composition
  (token → SOL), not the position's realized-PnL accounting, so there is no
  double-count.
- Decision-log metrics += `autoSwapped`, `solReceived` (from the claim result) for
  observability.

## claimed_fees_sol interaction (no double-count)

`claimed_fees_sol` is the position's realized fee value in SOL, recorded from the
pre-claim on-chain unclaimed fees (`unclaimedFeeSol(oc)`). The auto-swap happens
after the claim and only converts the physical base token to SOL in the wallet — it
does not touch the position or its PnL inputs. PnL accounting and wallet
consolidation are orthogonal; the swap changes neither `claimed_fees_sol` nor
`deploy_amount_sol`.

## Error handling / fail-safe

- Dry-run / paper: `claimFees` early-returns before any claim or swap — no swap.
- Cannot value the freed base (active-bin read fails) → caught → `swapSkipped`, no
  blind swap. Fail-safe polarity: when in doubt, do NOT swap.
- Swap failure (Jupiter error) → caught → claim still `success: true`, `swapSkipped`.
- Swap is capped to the measured `freed` delta — never the whole wallet (the same
  money-safety invariant `close` honors).
- Base mint == SOL (`SOL_MINT`) or missing → no swap (nothing to convert).
- All of this runs inside the existing tx mutex (the `claim_fees` tool already wraps
  the handler in `mutex.runExclusive`); no new concurrent signing path.

## Testing

Tests inject `ChainContext` (fake `sdk` pool, `connection`, `fetchImpl`, `sendTx`)
— no network, no real signing. Mirror the existing `close` / `claim_fees` test
setup.

- claimFees, live, freed value ≥ `minSwapSol` → `swapToken` invoked for the freed
  base amount; result `autoSwapped: true`, `solReceived` set.
- Live, freed value < `minSwapSol` → no swap; `swapSkipped` set; claim still success.
- `skipSwap: true` → no swap regardless of value.
- `baseMint === SOL_MINT` (or undefined) → no swap.
- `claimed: false` (no fee txs) → no swap.
- Swap throws / Jupiter errors → claim still `success: true`, `swapSkipped` set
  (best-effort).
- Dry-run → early-return, no balance read, no swap.
- Swap amount equals the measured freed delta, not the whole wallet base balance
  (seed a wallet with a pre-existing base balance; assert the swap input == freed
  delta only).
- Config: `getConfig` returns `minSwapSol === 0.01` by default; `update_config`
  rejects a non-numeric `minSwapSol`.
- `claim_fees` tool: passes `baseMint`/`skipSwap`/`minSwapSol` through; the
  `claimed_fees_sol` recording is unchanged (still records the pre-claim value).

## Out of scope (YAGNI)

- Adding the dust threshold to `close`'s swap (close frees the whole position base —
  large — so a dust guard is irrelevant; leave close unchanged).
- Auto-swap inside the guardian (the guardian never calls `claimFees`; its close
  path already swaps).
- Routing/slippage tuning for the claim swap beyond `swapToken`'s existing defaults.
- Swapping the quote-side (Y) fee — it is already SOL.
