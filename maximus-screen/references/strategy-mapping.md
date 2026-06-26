# Strategy Mapping Detail

## Strategy Mapping Guide

| Regime | Strategy | Range Notes |
|---|---|---|
| Dumping | `spot` | Below active bin, catch bounces |
| Ranging | `spot` | Balanced around active bin |
| Trending-up | `spot` or `bid_ask` | Consider `bid_ask` for wide pumps |
| Already-holding token | `token_side` | Token-only liquidity above bin |

---

## 9a. Safe Strategies for High-Volatility Pools

For high-volatility candidates (volatility > 5.0) that pass all security checks:

1. **Wide Range Spot Strategy** — wider range (15-20 bins) to prevent getting run over by short-term 10-15% swings. Keeps the position in-range longer to capture the high yield.
2. **Conservative Spot (Below Active Bin)** — single-sided or heavily biased below the active bin (e.g. `binsBelow: 10, binsAbove: 2`). Catches pullback bounces, avoids buying the local peak.
3. **Strict Security Gates** — volatility is only safe if volume is **organic**. Never deploy if security check fails. Fake volume dries up instantly, leaving illiquid tokens.
4. **SL Cooldown Enforcement** — ensure stop-loss cooldown is active to prevent revenge-deploying into the same dumping pool.

## 9b. Check Active Bin Before Deploy

**ALWAYS check the active bin before deploying** — tells you where price actually is relative to your planned range.

```
mcp_maximus_dlmm_get_active_bin {poolAddress: "<pool>"}
```

Use to:
- Center range around the active bin.
- Verify price hasn't moved since screening (especially volatile tokens).
- Decide range width: if active bin is deep negative (-600+), consider skipping or going wider.

**User preference (Jun 2026):** user expects to see the active bin before every deploy decision. Don't deploy blind.

## 9c. TVL Floor Adjustments (Low-TVL Pools)

For thin pools ($10k-20k TVL):
- Evaluate volume-to-TVL (VT) ratio first. High VT (e.g. >10x) concentrates fee generation heavily.
- Lower `minActiveTvl` screening filter temporarily to `5000` to capture high-yield ranging assets with clean security.
- Maintain strict safety gates: low top-10 concentration, disabled mint/freeze authority.

## 9d. Multiple Pools Per Token

Some tokens have MULTIPLE DLMM pools (different bin steps, TVLs, fee structures). The `fetch_eligible_pools` tool will return all of them.

Pick the pool with:
- Highest `feeActiveTvlRatio` — direct fee capture.
- Highest volume — fee concentration.
- Appropriate bin step (80-125 for most meme tokens).

## 9e. Target Low-Volatility Pools for Stable Yield

Look for low-volatility pools (volatility < 2.0) with:
1. **TVL and Volume** — solid TVL ($10k-$150k) and active 1h volume (>= $2k) to ensure fee capture.
2. **Narrower Ranges** — low volatility allows tighter, fee-efficient ranges (e.g. 10-15 bins) with reduced OOR risk.
3. **Stability** — ideal for holding positions longer term vs high-volatility meme pools.

## minBins Pitfall (Jun 2026)

Current `minBins=35` means even the minimum suggested range is 35 bins. With bin step 125, that's ~43% price coverage — way too wide for a $54 position. Liquidity spreads thin across 36+ bins, killing fee efficiency.

**Fix:** lower `minBins` to 15-20 for small capital ($30-100). Requires config change (`update_config`). Range guidance:
- 15 bins × 1.25% = ~19% coverage (tight)
- 20 bins = ~25% (moderate)

Keep `maxBins` at 40-50 for high-volatility exceptions.
