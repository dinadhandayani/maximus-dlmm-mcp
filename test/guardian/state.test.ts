import { expect, test, describe } from "vitest";
import { derivePositionState, minutesOutOfRangeFromSnapshots, impliedPriceSol, unclaimedFeeSol } from "../../src/guardian/state.js";
import type { PositionRow, SnapshotRow } from "../../src/db/types.js";
import type { OnChainPosition, MeteoraPnlEntry } from "../../src/chain/types.js";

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

test("quoteFrac is 1 when inventory is all quote (base fully converted to SOL)", () => {
  const s = derivePositionState(posRow(), onchain({ baseAmount: 0, quoteAmount: 1.5, currentValueSol: 1.5 }), 0.1, [], 0);
  expect(s.quoteFrac).toBeCloseTo(1);
});

test("quoteFrac is the quote share of total value for mixed inventory", () => {
  const s = derivePositionState(posRow(), onchain({ baseAmount: 10, quoteAmount: 0.6, currentValueSol: 2.0 }), 0.1, [], 0);
  expect(s.quoteFrac).toBeCloseTo(0.3);
});

test("quoteFrac is 0 when value is unresolved (fail-safe, no auto-close)", () => {
  const s = derivePositionState(posRow(), onchain({ baseAmount: 0, quoteAmount: 0, currentValueSol: 0 }), 0.1, [], 0);
  expect(s.quoteFrac).toBe(0);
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

describe("realized PnL", () => {
  const realized = (o: Partial<MeteoraPnlEntry>): MeteoraPnlEntry => ({
    depositsSol: 0, withdrawalsSol: 0, claimedFeesSol: 0, ...o,
  });

  test("API path: pnl = value + unclaimed + withdraw + claimed - deposits, over deposits", () => {
    const oc = onchain({ currentValueSol: 1.0, quoteAmount: 1.0, baseAmount: 0, unclaimedFeeQuote: 0.05 });
    const r = realized({ depositsSol: 1.0, withdrawalsSol: 0, claimedFeesSol: 0.2 });
    // (1.0 + 0.05 + 0 + 0.2 - 1.0) / 1.0 * 100 = 25
    const s = derivePositionState(posRow({ deploy_amount_sol: 1, claimed_fees_sol: 0 }), oc, 0.1, [], 0, r);
    expect(s.pnlPct).toBeCloseTo(25, 6);
  });

  test("self path (realized null): folds claimed_fees_sol so a claim does not drop PnL", () => {
    // After claiming 0.2 SOL of fees: unclaimed drops to 0, claimed_fees_sol = 0.2.
    const oc = onchain({ currentValueSol: 1.0, quoteAmount: 1.0, baseAmount: 0, unclaimedFeeQuote: 0 });
    const s = derivePositionState(posRow({ deploy_amount_sol: 1, claimed_fees_sol: 0.2 }), oc, 0.1, [], 0, null);
    // (1.0 + 0 + 0.2 - 1.0) / 1.0 * 100 = 20
    expect(s.pnlPct).toBeCloseTo(20, 6);
  });

  test("deposits<=0 falls back to the self path", () => {
    const oc = onchain({ currentValueSol: 1.1, quoteAmount: 1.1, baseAmount: 0, unclaimedFeeQuote: 0 });
    const r = realized({ depositsSol: 0, claimedFeesSol: 99 }); // bogus API data, deposits missing
    const s = derivePositionState(posRow({ deploy_amount_sol: 1, claimed_fees_sol: 0 }), oc, 0.1, [], 0, r);
    expect(s.pnlPct).toBeCloseTo(10, 6); // (1.1 - 1)/1*100, ignores the bogus claimed
  });

  test("unclaimedFeeSol values base fees via implied price", () => {
    const oc = onchain({ currentValueSol: 2.0, quoteAmount: 1.0, baseAmount: 10, unclaimedFeeBase: 2, unclaimedFeeQuote: 0.1 });
    expect(impliedPriceSol(oc)).toBeCloseTo(0.1, 9); // (2.0 - 1.0)/10
    expect(unclaimedFeeSol(oc)).toBeCloseTo(0.1 + 2 * 0.1, 9); // 0.3
  });
});
