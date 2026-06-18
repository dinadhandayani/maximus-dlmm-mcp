/**
 * Watchlist entry-trigger eval — pure, size-agnostic.
 *
 * A watchlisted pool is one that passed token-safety but failed the entry
 * economics gate (`entryGate`) at screen time — typically because it was too
 * thin (vol below threshold). Rather than re-running full discovery, the harness
 * stores the pool with a volume trigger and polls it on a tight cadence. This fn
 * answers the only deterministic question Maximus gates on: has the pool's
 * trigger-window volume recovered to the re-entry threshold?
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
 * @param curVolUsd      the pool's CURRENT trigger-window volume (USD), fetched live
 * @param triggerVolUsd  the stored re-entry threshold (USD)
 */
export function evalWatchTrigger(curVolUsd: number, triggerVolUsd: number): WatchTriggerResult {
  if (!Number.isFinite(curVolUsd) || !Number.isFinite(triggerVolUsd) || triggerVolUsd <= 0) {
    return { triggered: false, reason: "invalid or missing volume data" };
  }
  if (curVolUsd >= triggerVolUsd) {
    return { triggered: true, reason: `vol $${fmt(curVolUsd)} ≥ trigger $${fmt(triggerVolUsd)}` };
  }
  return { triggered: false, reason: `vol $${fmt(curVolUsd)} < trigger $${fmt(triggerVolUsd)}` };
}
