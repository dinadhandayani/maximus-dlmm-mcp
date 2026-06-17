/**
 * Watchlist entry-trigger eval — pure, size-agnostic.
 *
 * A watchlisted pool is one that passed token-safety but failed the entry
 * economics gate (`entryGate`) at screen time — typically because it was too
 * thin (24h vol below `minEntryVol24hUsd`). Rather than re-running full
 * discovery, the harness stores the pool with a volume trigger and polls it on
 * a tight cadence. This fn answers the only deterministic question Maximus
 * gates on: has the pool's 24h volume recovered to the re-entry threshold?
 *
 * Fail-safe polarity: bad/missing data → NOT triggered. A non-finite volume
 * must never manufacture a false entry signal (mirrors the CLAUDE.md invariant
 * that bad data never produces an unsafe action). Note this is the inverse of
 * `entryGate`, where the safe outcome is `ok:false`; here the safe outcome is
 * `triggered:false`. Both mean "do nothing on garbage".
 */

export interface WatchTriggerResult {
  triggered: boolean;
  reason: string;
}

const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");

/**
 * @param curVol24hUsd      the pool's CURRENT 24h volume (USD), fetched live
 * @param triggerVol24hUsd  the stored re-entry threshold (USD)
 */
export function evalWatchTrigger(curVol24hUsd: number, triggerVol24hUsd: number): WatchTriggerResult {
  if (
    !Number.isFinite(curVol24hUsd) ||
    !Number.isFinite(triggerVol24hUsd) ||
    triggerVol24hUsd <= 0
  ) {
    return { triggered: false, reason: "invalid or missing volume data" };
  }
  if (curVol24hUsd >= triggerVol24hUsd) {
    return { triggered: true, reason: `vol $${fmt(curVol24hUsd)} ≥ trigger $${fmt(triggerVol24hUsd)}` };
  }
  return { triggered: false, reason: `vol $${fmt(curVol24hUsd)} < trigger $${fmt(triggerVol24hUsd)}` };
}
