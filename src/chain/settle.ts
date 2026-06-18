import type { ChainContext } from "./context.js";
import { getWalletBalances } from "./balances.js";

/** Tunes the post-close/claim balance poll. Tests inject a fast `sleep`. */
export interface SettleOpts {
  /** Max balance reads (default 5). */
  attempts?: number;
  /** Delay between reads in ms (default 1500). */
  delayMs?: number;
  /** Injectable sleep; defaults to a real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Re-read the on-chain `baseMint` balance until it rises above `baseBefore`, then
 * return the freed delta. Handles the Helius/RPC indexer lag: a close/claim tx may
 * confirm seconds before the freed tokens show up in the indexed balance, which
 * would otherwise read freed≈0 and silently skip the auto-swap. Stays a strict
 * before/after DIFF — never the whole wallet — so the freed-delta cap invariant
 * holds. Returns ≤0 if the balance never moves within the attempts (no swap).
 */
export async function settleFreedBase(
  ctx: ChainContext,
  baseMint: string,
  baseBefore: number,
  opts: SettleOpts = {},
): Promise<number> {
  const attempts = opts.attempts ?? 5;
  const delayMs = opts.delayMs ?? 1500;
  const sleep = opts.sleep ?? realSleep;
  let freed = 0;
  for (let i = 0; i < attempts; i++) {
    const balances = await getWalletBalances(ctx);
    const baseAfter = balances.tokens.find((t) => t.mint === baseMint)?.amount ?? 0;
    freed = baseAfter - baseBefore;
    if (freed > 0) break;
    if (i < attempts - 1) await sleep(delayMs);
  }
  return freed;
}
