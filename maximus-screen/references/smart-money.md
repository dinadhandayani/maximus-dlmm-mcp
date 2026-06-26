# Smart-Money Advisory Detail

Smart-money (SM) conviction is an **advisory signal**, not a blocking gate. It informs deployment decisions — position sizing conservatism, bin range, strategy choice — but never auto-skips a pool. A pool with zero active SM can still be deployed if safety, economics, and narrative are strong.

## Using `evaluate_smart_money`

The `mcp_maximus_dlmm_evaluate_smart_money` tool natively checks active holdings and maker token tags (filtering out paper hands and dead bags). 

It returns:
- `activeCount`: The number of smart money wallets actively holding the token.
- `exitRate`: The ratio of exited smart money wallets vs total checked.
- `advisoryTiers`: Categorized action ("normal_deploy", "conservative", "high_risk").
- `reasons`: Explanation for the tier.

**DO NOT run manual checks.** Rely on the tool's output to determine your strategy.

## Advisory Conviction Tiers

| Active SM wallets (from tool output) | Advisory action |
|---|---|
| **3+** | Strong conviction. Normal deployment. |
| **1-2** | Moderate conviction. Deploy with slightly more conservative bins. |
| **0** | Weak conviction signal. Deploy only if safety is clean, economics pass, and narrative/price action justifies it. Use tighter ranges and note the weak SM in the deploy reason. |

## SM Exit Rate (Advisory — Historical Reference, NOT a Gate)

| SM Exit Rate (from tool) | Advisory | Historical Evidence |
|---|---|---|
| ≤50% | Healthy conviction — normal deploy | FLKR: 50% exit, top holder accumulating, live |
| 50-70% | Moderate — check accumulation signal | — |
| ≥70% | ⚠️ High distribution risk. Deploy ONLY if fundamentals (safety, yield, narrative, price action) are strong enough to compensate. Consider narrower range + tighter stop-loss. | GTAVI: 77% exit, deployed anyway → -100% stop-loss |
| ≥80% | ⚠️ Very high distribution risk. Deploy only with exceptional justification (e.g. fresh CTO with strong community, viral narrative, clean safety). | Merlin: 80%, ZERO: 87%, drooling: 95% |

**IMPORTANT — the GTAVI lesson:** GTAVI's -100% failure was a case where the LLM deployed into 77% SM exit with NO compensating fundamentals — a thin TVL trap. The lesson is **not** "never deploy with high SM exit" but rather **"when SM exit is high, require stronger fundamentals before deploying."** A token with 85% SM exit but also +30% volume growth, 3%/day yield, clean safety, and a viral narrative is a different animal from GTAVI's thin-TVL distribution trap. Use judgment.
