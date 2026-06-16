export type FlipLeg = "sol" | "token";
export type FlipAction = "FLIP_TO_TOKEN" | "FLIP_TO_SOL" | "HOLD";

export interface FlipState {
  leg: FlipLeg;
  inRange: boolean;
  activeBin: number;
  lowerBin: number;
  upperBin: number;
}

/**
 * Decide the next flip move. A sol-leg (bids below) converts to token once the
 * active bin falls below the whole range; a token-leg (asks above) converts to
 * SOL once the active bin rises above the whole range. Otherwise hold.
 */
export function evaluateFlip(f: FlipState): FlipAction {
  if (f.leg === "sol" && !f.inRange && f.activeBin < f.lowerBin) return "FLIP_TO_TOKEN";
  if (f.leg === "token" && !f.inRange && f.activeBin > f.upperBin) return "FLIP_TO_SOL";
  return "HOLD";
}

import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { SOL_MINT, persistsState } from "../chain/context.js";
import { paperId } from "./paper.js";
import type { Mutex } from "./mutex.js";
import type { GuardianDeps } from "./deps.js";
import type { PositionRow } from "../db/types.js";
import type { OnChainPosition } from "../chain/types.js";
import type { PositionState } from "./types.js";
import type { RuntimeConfig } from "../db/repos/config.js";
import { getPosition, closePosition as dbClosePosition, insertPosition } from "../db/repos/positions.js";
import { recordClose, recordDeploy } from "../db/repos/poolMemory.js";
import { appendDecision } from "../db/repos/decisions.js";

interface FlipParams {
  leg: FlipLeg;
  flipCount: number;
  span: number;
}

/** Close a flip position fully to SOL and end the cycle (stop-loss or maxFlips). */
async function closeToSol(
  ctx: ChainContext,
  db: Database,
  deps: GuardianDeps,
  position: PositionRow,
  pnlPct: number,
  action: string,
  reason: string,
  now: number,
): Promise<void> {
  const res = await deps.closePosition(ctx, {
    positionAddress: position.id,
    poolAddress: position.pool,
    baseMint: position.base_mint,
  });
  appendDecision(db, {
    ts: now, actor: "guardian", action, pool: position.pool, position_id: position.id,
    summary: "flip cycle end", reason, metrics: { pnlPct, dryRun: ctx.dryRun, paper: ctx.paper, success: res.success },
  });
  if (res.success && persistsState(ctx)) {
    dbClosePosition(db, position.id, now);
    recordClose(db, position.pool, pnlPct);
  }
}

/** Execute one flip: close-keep-asset, then redeploy the opposite side using the
 *  freed balance delta (never the whole wallet). */
async function executeFlip(
  ctx: ChainContext,
  db: Database,
  deps: GuardianDeps,
  position: PositionRow,
  action: "FLIP_TO_TOKEN" | "FLIP_TO_SOL",
  fp: FlipParams,
  pnlPct: number,
  now: number,
): Promise<void> {
  const balBefore = await deps.getWalletBalances(ctx);
  const tokenBefore = balBefore.tokens.find((t) => t.mint === position.base_mint)?.amount ?? 0;
  const solBefore = balBefore.solBalance;

  const closeRes = await deps.closePosition(ctx, {
    positionAddress: position.id, poolAddress: position.pool, baseMint: position.base_mint, skipSwap: true,
  });
  if (!closeRes.success) {
    appendDecision(db, {
      ts: now, actor: "guardian", action: "flip", pool: position.pool, position_id: position.id,
      summary: "flip close failed", reason: action, metrics: { dryRun: ctx.dryRun, closeSuccess: false },
    });
    return; // leave the position; retried next cycle
  }
  appendDecision(db, {
    ts: now, actor: "guardian", action: "flip", pool: position.pool, position_id: position.id,
    summary: action, reason: `flip #${fp.flipCount + 1}`, metrics: { pnlPct, dryRun: ctx.dryRun, paper: ctx.paper, closeSuccess: true },
  });
  if (ctx.dryRun && !ctx.paper) return;

  dbClosePosition(db, position.id, now);
  const balAfter = await deps.getWalletBalances(ctx);

  // Paper: no real tx moved the wallet, so size the new leg from the cost basis
  // (approximating freed capital) and record the new entry price for the simulator.
  let paperPrice = 0;
  if (ctx.paper) {
    try { paperPrice = (await deps.getActiveBin(ctx, position.pool)).price; } catch { paperPrice = 0; }
  }

  let deployRes;
  let newLeg: FlipLeg;
  if (action === "FLIP_TO_TOKEN") {
    const tokenAfter = balAfter.tokens.find((t) => t.mint === position.base_mint)?.amount ?? 0;
    const freedToken = ctx.paper
      ? (paperPrice > 0 ? position.deploy_amount_sol / paperPrice : 0)
      : Math.max(0, tokenAfter - tokenBefore);
    newLeg = "token";
    deployRes = await deps.deployPosition(ctx, {
      poolAddress: position.pool, strategy: "bid_ask", amountSol: 0, amountBase: freedToken, binsBelow: 0, binsAbove: fp.span,
    });
  } else {
    const freedSol = ctx.paper ? position.deploy_amount_sol : Math.max(0, balAfter.solBalance - solBefore);
    newLeg = "sol";
    deployRes = await deps.deployPosition(ctx, {
      poolAddress: position.pool, strategy: "bid_ask", amountSol: freedSol, binsBelow: fp.span, binsAbove: 0,
    });
  }

  const newId = deployRes.position ?? (ctx.paper ? paperId(position.pool, now) : undefined);
  if (deployRes.success && newId) {
    insertPosition(db, {
      id: newId, pool: position.pool, base_mint: position.base_mint, quote_mint: SOL_MINT,
      strategy: "bid_ask_flip", bin_lower: deployRes.lowerBinId ?? 0, bin_upper: deployRes.upperBinId ?? 0,
      deploy_amount_sol: position.deploy_amount_sol,
      deploy_params: { managed: "bid_ask_flip", leg: newLeg, flipCount: fp.flipCount + 1, span: fp.span, baseMint: position.base_mint, deployPriceSol: ctx.paper ? paperPrice : undefined },
      deployed_at: now,
    });
    recordDeploy(db, position.pool, now);
  } else {
    appendDecision(db, {
      ts: now, actor: "guardian", action: "flip", pool: position.pool, position_id: position.id,
      summary: "flip redeploy failed", reason: "capital freed in wallet", metrics: { redeploySuccess: false },
    });
  }
}

/** Route a managed flip position: stop-loss ends it; else flip or hold; maxFlips ends it. */
export async function runFlipPosition(
  ctx: ChainContext,
  db: Database,
  mutex: Mutex,
  deps: GuardianDeps,
  position: PositionRow,
  onChain: OnChainPosition,
  state: PositionState,
  cfg: RuntimeConfig,
  now: number,
): Promise<void> {
  await mutex.runExclusive(async () => {
    const fresh = getPosition(db, position.id);
    if (!fresh || fresh.status !== "open") return;

    const params = JSON.parse(fresh.deploy_params || "{}") as { leg?: FlipLeg; flipCount?: number; span?: number };
    const fp: FlipParams = { leg: params.leg ?? "sol", flipCount: params.flipCount ?? 0, span: params.span ?? 20 };

    if (state.pnlPct <= cfg.slPct) {
      await closeToSol(ctx, db, deps, position, state.pnlPct, "STOP_LOSS", `pnl ${state.pnlPct}% <= ${cfg.slPct}%`, now);
      return;
    }

    const action = evaluateFlip({
      leg: fp.leg, inRange: onChain.inRange, activeBin: onChain.activeBin, lowerBin: onChain.lowerBin, upperBin: onChain.upperBin,
    });
    if (action === "HOLD") return;

    if (fp.flipCount >= cfg.maxFlips) {
      await closeToSol(ctx, db, deps, position, state.pnlPct, "flip_end", `reached maxFlips ${cfg.maxFlips}`, now);
      return;
    }

    await executeFlip(ctx, db, deps, position, action, fp, state.pnlPct, now);
  });
}
