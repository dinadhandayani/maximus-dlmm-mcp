import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import type { OnChainPosition } from "../chain/types.js";
import type { PositionRow } from "../db/types.js";
import { listOpenPositions } from "../db/repos/positions.js";
import { getActiveBin } from "../chain/activeBin.js";
import { getPoolFeePerTvl24h } from "../screening/feeMetrics.js";
import type { GuardianDeps } from "./deps.js";

/** Synthetic position id for paper deploys (no real on-chain position exists). */
export const PAPER_PREFIX = "paper-";
export function paperId(pool: string, now: number): string {
  return `${PAPER_PREFIX}${pool}-${now}`;
}

interface DeployParams {
  side?: string;
  managed?: string;
  leg?: string;
  binsBelow?: number;
  binsAbove?: number;
  deployPriceSol?: number;
}

/**
 * Crude base-token exposure fraction (0 = all SOL/quote, 1 = all base), used to
 * model how much a paper position's value tracks the base price. Derived from the
 * deploy shape: bins above the active price hold base, bins below hold quote.
 *  - token_side (all above)      -> 1
 *  - flip "sol" leg / bid (below) -> 0
 *  - flip "token" leg            -> 1
 *  - symmetric spot              -> 0.5
 */
export function betaFor(params: DeployParams): number {
  if (params.side === "token") return 1;
  if (params.managed === "bid_ask_flip") return params.leg === "token" ? 1 : 0;
  const below = params.binsBelow ?? 0;
  const above = params.binsAbove ?? 0;
  const total = below + above;
  if (total <= 0) return 0.5;
  return above / total;
}

/**
 * Simulate on-chain position state for paper mode from DB rows + live pool price.
 * Price-tracked approximation (see betaFor): value ≈ cost·(1 + β·priceReturn),
 * fees accrued crudely from the pool's 24h fee/TVL while in range. NOT
 * penny-accurate — enough to fire SL/TP/OOR/flip realistically.
 */
export async function simulatePaperPositions(
  ctx: ChainContext,
  db: Database,
  now: number,
  getBin: typeof getActiveBin = getActiveBin,
  getFeeTvl: typeof getPoolFeePerTvl24h = getPoolFeePerTvl24h,
): Promise<OnChainPosition[]> {
  const open = listOpenPositions(db);
  const out: OnChainPosition[] = [];
  for (const pos of open) {
    let params: DeployParams = {};
    try {
      params = JSON.parse(pos.deploy_params || "{}") as DeployParams;
    } catch {
      params = {};
    }

    let activeBin = pos.bin_lower; // assume in-range if price unreadable
    let price = 0;
    try {
      const bin = await getBin(ctx, pos.pool);
      activeBin = bin.binId;
      price = bin.price > 0 ? bin.price : 0;
    } catch {
      price = 0;
    }

    const cost = pos.deploy_amount_sol;
    const beta = betaFor(params);
    const deployPrice = params.deployPriceSol ?? 0;
    const r = deployPrice > 0 && price > 0 ? (price - deployPrice) / deployPrice : 0;
    const value = Math.max(0, cost * (1 + beta * r));

    const inRange = activeBin >= pos.bin_lower && activeBin <= pos.bin_upper;

    let feeTvl = 0;
    try {
      feeTvl = (await getFeeTvl(ctx, pos.pool)) ?? 0;
    } catch {
      feeTvl = 0;
    }
    const minutesOpen = Math.max(0, (now - pos.deployed_at) / 60_000);
    const accruedFeeQuote = inRange ? Math.max(0, cost * feeTvl * (minutesOpen / 1440)) : 0;

    const quoteAmount = value * (1 - beta);
    const baseAmount = price > 0 ? (value * beta) / price : 0;

    out.push({
      position: pos.id,
      pool: pos.pool,
      baseMint: pos.base_mint,
      lowerBin: pos.bin_lower,
      upperBin: pos.bin_upper,
      activeBin,
      inRange,
      baseAmount,
      quoteAmount,
      unclaimedFeeBase: 0,
      unclaimedFeeQuote: accruedFeeQuote,
      currentValueSol: quoteAmount + baseAmount * price, // == value
    });
  }
  return out;
}

/**
 * Wrap real guardian deps so the guardian sees simulated positions instead of
 * reading the chain. Everything else (active bin, fee metric, deploy/close —
 * which no-op under dry-run) stays real.
 */
export function makePaperDeps(real: GuardianDeps, db: Database): GuardianDeps {
  return {
    ...real,
    getOnChainPositions: (ctx, _opts) =>
      simulatePaperPositions(ctx, db, Date.now(), real.getActiveBin, real.getPoolFeePerTvl24h),
  };
}
