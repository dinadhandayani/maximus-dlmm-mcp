export type StratSide = "sol" | "token" | "sol_to_token";
export type StratType = "spot" | "bid_ask" | "curve";

export interface RangeRecipe {
  binsBelow: number;
  binsAbove: number;
  rangePct?: { lowerPct: number; upperPct: number };
  note?: string;
}

export interface EntrySignal {
  signal: string;
  op?: ">=" | "<=" | ">" | "<";
  value?: number;
  note?: string;
}

export interface StrategyDef {
  id: string;
  label: string;
  stages: number[];
  side: StratSide;
  strategyType: StratType;
  range: RangeRecipe;
  entrySignals: EntrySignal[];
  managed: boolean;
  executableNow: boolean;
  riskNote: string;
}

/**
 * The named LP strategies the harness chooses among. `side: "sol"` places
 * liquidity below the active bin (SOL bids); `side: "token"` above it (token
 * asks). `range` feeds straight into deploy_position's binsBelow/binsAbove.
 */
export const STRATEGIES: StrategyDef[] = [
  {
    id: "tight_range_spot",
    label: "Tight Range Spot",
    stages: [1],
    side: "sol",
    strategyType: "spot",
    range: { binsBelow: 25, binsAbove: 0 },
    entrySignals: [
      { signal: "priceChangePct", op: ">=", value: 0, note: "token pumping" },
      { signal: "entryGate", note: "passes check_entry: 24h-vol floor + size-diluted daily fee-yield hurdle (config: minEntryVol24hUsd, minEntryDailyYieldPct)" },
      { signal: "narrative", note: "good narrative" },
    ],
    managed: false,
    executableNow: true,
    riskNote: "Single-side SOL on a pumping token; out of range if it keeps climbing away.",
  },
  {
    id: "spot_on_dump",
    label: "Spot on Dump",
    stages: [2],
    side: "sol",
    strategyType: "spot",
    range: { binsBelow: 30, binsAbove: 0 },
    entrySignals: [
      { signal: "priceChangePct", op: "<=", value: -30, note: "dump >= 30% / 5m" },
      { signal: "entryGate", note: "passes check_entry: 24h-vol floor + size-diluted daily fee-yield hurdle (config: minEntryVol24hUsd, minEntryDailyYieldPct)" },
      { signal: "retrace", note: "healthy dump (top holder selling); must retrace" },
    ],
    managed: false,
    executableNow: true,
    riskNote: "Buying a dip; if it keeps dumping you accumulate a falling token.",
  },
  {
    id: "retrace_bid_ask",
    label: "Retrace Bid-Ask",
    stages: [2],
    side: "sol",
    strategyType: "bid_ask",
    range: { binsBelow: 20, binsAbove: 0 },
    entrySignals: [{ signal: "priceChangePct", op: ">=", value: 0, note: "token pumping" }],
    managed: false,
    executableNow: true,
    riskNote: "Bid-ask tight range on a pump; concentrated, sharp moves whipsaw fees.",
  },
  {
    id: "spot_wide",
    label: "Spot Wide (Evil Panda)",
    stages: [3],
    side: "sol",
    strategyType: "spot",
    range: { binsBelow: 60, binsAbove: 0, rangePct: { lowerPct: -85, upperPct: 0 }, note: "true range via rangePct; binsBelow is the fallback" },
    entrySignals: [{ signal: "priceChangePct", op: ">=", value: 0, note: "token pumping; mcap-capped by sizingGuard" }],
    managed: false,
    executableNow: true,
    riskNote: "Wide single-side SOL; big-size play, capped to <=40 SOL under 1M mcap.",
  },
  {
    id: "token_side",
    label: "Token Side",
    stages: [1],
    side: "token",
    strategyType: "spot",
    range: { binsBelow: 0, binsAbove: 25 },
    entrySignals: [{ signal: "token", note: "runner at bottom, or dumped 50-70% with healthy community" }],
    managed: false,
    executableNow: true,
    riskNote: "Holds the token (bought first); directional risk on top of LP. Execution lands in sub-project 2.",
  },
  {
    id: "bid_ask_flip",
    label: "Bid-Ask Flip",
    stages: [1],
    side: "sol_to_token",
    strategyType: "bid_ask",
    range: { binsBelow: 20, binsAbove: 0 },
    entrySignals: [{ signal: "flip", note: "single-side SOL entry; flips to token-only on conversion" }],
    managed: true,
    executableNow: true,
    riskNote: "Multi-leg managed flip; execution lands in sub-project 3.",
  },
];
