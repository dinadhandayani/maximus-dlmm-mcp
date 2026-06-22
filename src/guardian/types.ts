import type { RuntimeConfig } from "../db/repos/config.js";

/** The exit rules, in fixed priority order. */
export type RuleType =
  | "STOP_LOSS"
  | "TAKE_PROFIT"
  | "TRAILING_TP"
  | "OOR_ALL_QUOTE"
  | "OOR_ALL_BASE"
  | "OUT_OF_RANGE"
  | "LOW_YIELD";

/** What the guardian should do with a position this tick. The guardian is
 *  exit-only — it CLOSEs or STAYs, never opens/re-centers. Re-entry after an
 *  OOR close is the LLM harness's job (via the deploy_position MCP tool). */
export type ActionType = "CLOSE" | "STAY";

/**
 * A snapshot of everything the rule engine needs about one open position.
 * Pure value object — no DB rows, no chain handles. The guardian (Plan 5)
 * derives this from the latest snapshot + position row + live reads.
 */
export interface PositionState {
  pnlPct: number;            // current PnL %, can be negative
  peakPnlPct: number;        // highest PnL % observed so far
  inRange: boolean;          // is the active bin within the position's bins
  minutesOutOfRange: number; // consecutive minutes currently out of range (0 if in range)
  feePerTvl24h: number;      // trailing 24h fee yield over TVL
  minutesOpen: number;       // age of the position in minutes
  quoteFrac: number;         // quote (SOL) share of total position value, 0..1; 1 = all-SOL (pumped out the top)
  skipOor?: boolean; // true for single-side token positions that are out of range by design
  oorDirection: "none" | "above" | "below"; // which side we're OOR on: none=in-range, above=pumped past top, below=dumped past bottom
}

/** The subset of runtime config the rule engine reads. */
export type RuleConfig = Pick<
  RuntimeConfig,
  | "slPct"
  | "takeProfitPct"
  | "trailingDropPct"
  | "trailingActivationPct"
  | "trailingMinExitPct"
  | "oorWaitMinutes"
  | "oorAllQuoteWaitMinutes"
  | "oorAllBaseWaitMinutes"
  | "lowYieldThreshold"
  | "lowYieldGraceMinutes"
>;

/** The decision for one position this tick. */
export interface RuleDecision {
  action: ActionType;
  rule: RuleType | null; // null when action is STAY
  reason: string;
  metrics: Record<string, number | boolean>;
}

/** A cooldown to apply to a pool after an action. */
export interface CooldownSpec {
  ms: number;
  reason: string;
}

/** Config subset for cooldown derivation. */
export type CooldownConfig = Pick<
  RuntimeConfig,
  | "lowYieldCooldownMs"
  | "stopLossCooldownMs"
  | "takeProfitCooldownMs"
  | "defaultCloseCooldownMs"
>;
