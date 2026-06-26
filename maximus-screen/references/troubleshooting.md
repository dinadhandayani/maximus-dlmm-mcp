# Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| No candidates | Filters too tight | Check `mcp_maximus_dlmm_get_screening_config` thresholds |
| All fail safety | Rug score threshold | Wait for next cycle, or adjust `get_screening_config` |
| Deploy fails | Size exceeds cap | Check wallet balance, reduce to 0.8 (fixed) |
| Re-entry blocked | Pool just closed | `screen_pools` auto-excludes; check `get_recent_decisions` for cooldown context |
| SM conviction unclear | Tool shows 0 active | This is accurate. Trust the `evaluate_smart_money` tool output. |
| All SCREEN cycles exit code 1 | Upstream LLM provider rate-limited or down | Check session DB message count or 429 reset window. |
| SCREEN log shows "⏱ Timeout — denying command" but position is live | hermes `-Q` agent timed out before relaying result, but MCP daemon already submitted the on-chain transaction successfully | Verify with `mcp_maximus_dlmm_list_positions` — if the position exists, deploy succeeded. Timeout is in the hermes agent layer, NOT in the on-chain transaction. No action needed. |
| Need to rank pools by fee potential | Sorting strategy | Rely on `mcp_maximus_dlmm_get_pool_metrics` and `feeActiveTvlRatio` from candidates. |
