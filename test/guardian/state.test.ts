import { expect, test } from "vitest";
import { derivePositionState, minutesOutOfRangeFromSnapshots } from "../../src/guardian/state.js";
import type { PositionRow, SnapshotRow } from "../../src/db/types.js";
import type { OnChainPosition } from "../../src/chain/types.js";

function posRow(over: Partial<PositionRow> = {}): PositionRow {
  return {
    id: "pos1", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", status: "open",
    strategy: "spot", bin_lower: 90, bin_upper: 110, deploy_amount_sol: 1, deploy_params: "{}",
    peak_pnl_pct: 0, claimed_fees_sol: 0, deployed_at: 0, closed_at: null, ...over,
  };
}

function onchain(over: Partial<OnChainPosition> = {}): OnChainPosition {
  return {
    position: "pos1", pool: "PoolA", baseMint: "MintX", lowerBin: 90, upperBin: 110, activeBin: 100,
    inRange: true, baseAmount: 0, quoteAmount: 1.2, unclaimedFeeBase: 0, unclaimedFeeQuote: 0,
    currentValueSol: 1.2, ...over,
  };
}

test("pnlPct from cost basis: value 1.2 SOL on 1.0 deploy = +20%", () => {
  const s = derivePositionState(posRow({ deploy_amount_sol: 1 }), onchain({ currentValueSol: 1.2 }), 0.1, [], 60_000);
  expect(s.pnlPct).toBeCloseTo(20);
  expect(s.minutesOpen).toBeCloseTo(1);
  expect(s.feePerTvl24h).toBe(0.1);
  expect(s.inRange).toBe(true);
});

test("peakPnlPct is max(stored, current)", () => {
  expect(derivePositionState(posRow({ peak_pnl_pct: 50 }), onchain({ currentValueSol: 1.2 }), 0.1, [], 0).peakPnlPct).toBe(50);
  expect(derivePositionState(posRow({ peak_pnl_pct: 5 }), onchain({ currentValueSol: 1.2 }), 0.1, [], 0).peakPnlPct).toBeCloseTo(20);
});

test("unclaimed fees count toward value (base fees priced via implied price)", () => {
  const oc = onchain({ baseAmount: 1, quoteAmount: 0, currentValueSol: 2, unclaimedFeeBase: 0.5, unclaimedFeeQuote: 0 });
  const s = derivePositionState(posRow({ deploy_amount_sol: 1 }), oc, 0.1, [], 0);
  expect(s.pnlPct).toBeCloseTo(200);
});

test("minutesOutOfRange: 0 when in range", () => {
  expect(minutesOutOfRangeFromSnapshots(true, [], 1000)).toBe(0);
});

test("minutesOutOfRange: from oldest consecutive out-of-range snapshot", () => {
  const snaps: SnapshotRow[] = [
    { id: 2, position_id: "p", ts: 100_000, pnl_pct: 0, active_bin: 0, in_range: 0, fees_sol: 0 },
    { id: 1, position_id: "p", ts: 40_000, pnl_pct: 0, active_bin: 0, in_range: 0, fees_sol: 0 },
  ];
  expect(minutesOutOfRangeFromSnapshots(false, snaps, 160_000)).toBeCloseTo(2);
});

test("minutesOutOfRange: stops at the most recent in-range snapshot", () => {
  const snaps: SnapshotRow[] = [
    { id: 3, position_id: "p", ts: 100_000, pnl_pct: 0, active_bin: 0, in_range: 0, fees_sol: 0 },
    { id: 2, position_id: "p", ts: 70_000, pnl_pct: 0, active_bin: 0, in_range: 1, fees_sol: 0 },
    { id: 1, position_id: "p", ts: 40_000, pnl_pct: 0, active_bin: 0, in_range: 0, fees_sol: 0 },
  ];
  expect(minutesOutOfRangeFromSnapshots(false, snaps, 160_000)).toBeCloseTo(1);
});

test("skipOor is true when deploy_params.side is token", () => {
  const p = posRow({ deploy_params: JSON.stringify({ side: "token" }) });
  expect(derivePositionState(p, onchain(), 0.1, [], 0).skipOor).toBe(true);
});

test("skipOor is false for a normal SOL-side position", () => {
  const p = posRow({ deploy_params: JSON.stringify({ side: "sol" }) });
  expect(derivePositionState(p, onchain(), 0.1, [], 0).skipOor).toBe(false);
});
