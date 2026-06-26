# Safety Gates Detail

## Security Evaluation (`evaluate_token_security`)

The `mcp_maximus_dlmm_evaluate_token_security` tool handles all safety checks natively and deterministically. It returns `isSafe` and an array of `reasons`.

**Safety Checks Enforced Natively:**
- Honeypot status
- Rug ratio
- Contract open source status
- Liquidity depth
- Top 10 holder concentration
- Creator holding status
- Bot/dev holding dominance

**DO NOT check these properties manually or hallucinate them.** Just look at the `isSafe` boolean returned by the MCP tool.

## Bot Owner / Bot Holder Check — HARD GATE (Not Advisory)

**Programmatic Enforcement:** A hard **8% bot holders gate** is coded into `deploy_position` and `deploy_token_side` using `bot_holders_pct` from `getTokenInfo` (Jupiter datapi). Deploy fails automatically if breached.

**DO NOT use judgment to override this gate.** No narrative, yield, or SM signal compensates for artificial volume. Skip and move on.

**Strict Compliance:** Never bypass this gate for "good narratives" or "KOLs/creator onboarded" stories.

## What `get_token_info` Covers vs Security Evaluation

The MCP `get_token_info` provides partial audit data — mint/freeze disabled, `top_holders_pct`, `bot_holders_pct` — but does NOT cover `rug_ratio`, `honeypot`, creator status, or smart-money holder analysis. That's why the `evaluate_token_security` MCP tool is mandatory and cannot be substituted by `get_token_info`.
