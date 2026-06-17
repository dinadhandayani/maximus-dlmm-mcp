import { z } from "zod";
import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { SOL_MINT, persistsState } from "../chain/context.js";
import { paperId } from "../guardian/paper.js";
import type { Mutex } from "../guardian/mutex.js";
import { getWalletBalances } from "../chain/balances.js";
import { getActiveBin } from "../chain/activeBin.js";
import { getOnChainPositions } from "../chain/positions.js";
import { deployPosition } from "../chain/deploy.js";
import { computeBinRange } from "../chain/range.js";
import { closePosition } from "../chain/close.js";
import { claimFees } from "../chain/claim.js";
import { swapToken } from "../chain/swap.js";
import { screenPools } from "../screening/screen.js";
import { getTokenInfo, getTokenNarrative } from "../screening/token.js";
import { listOpenPositions, getPosition, insertPosition, closePosition as dbClosePosition } from "../db/repos/positions.js";
import { recordDeploy } from "../db/repos/poolMemory.js";
import { appendDecision, recentDecisions } from "../db/repos/decisions.js";
import { getConfig, setConfig, DEFAULT_CONFIG, type RuntimeConfig } from "../db/repos/config.js";
import { getScreeningConfig, setScreeningConfig, validateScreeningValue } from "../db/repos/screeningConfig.js";
import type { ScreeningConfig } from "../screening/types.js";
import { blacklistAdd, blacklistRemove, blocklistAdd, blocklistRemove } from "../db/repos/lists.js";
import { watchAdd, watchRemove, listWatch, getWatch, touchWatch } from "../db/repos/watchlist.js";
import { evalWatchTrigger } from "../strategy/watchTrigger.js";
import { getPoolMetrics24h } from "../screening/feeMetrics.js";
import { STRATEGIES } from "../strategy/catalog.js";
import { suggestSizing, sizingGuard } from "../strategy/sizing.js";
import { entryGate } from "../strategy/entry.js";

export interface ToolContext {
  ctx: ChainContext;
  db: Database;
  mutex: Mutex;
}

export interface ToolDef {
  description: string;
  inputSchema: z.ZodRawShape;
  handler: (tc: ToolContext, args: Record<string, unknown>) => Promise<unknown>;
}

const STRATEGY = z.enum(["spot", "curve", "bid_ask"]);

/** Active-bin price at deploy, stored in paper positions so the guardian's paper
 *  simulator can track value vs entry. Fail-safe to 0 (simulator treats 0 as
 *  "no price move"). */
async function paperDeployPrice(ctx: ToolContext["ctx"], pool: string): Promise<number> {
  try {
    return (await getActiveBin(ctx, pool)).price;
  } catch {
    return 0;
  }
}

/** Build the MCP tool registry. Read tools call directly; write tools run under
 *  the shared mutex and log an actor:"harness" decision. */
export function buildTools(): Record<string, ToolDef> {
  return {
    // ── Read / research ──
    screen_pools: {
      description: "Discover and rank candidate DLMM pools (excludes held/cooldown/blacklisted).",
      inputSchema: { limit: z.number().int().positive().max(50).optional() },
      handler: (t, a) => screenPools(t.ctx, t.db, { limit: a.limit as number | undefined, config: getScreeningConfig(t.db) }),
    },
    list_positions: {
      description: "List open positions with current on-chain value and PnL%.",
      inputSchema: {},
      handler: async (t) => {
        const open = listOpenPositions(t.db);
        const priceCache = new Map<string, number>();
        const onChain = await getOnChainPositions(t.ctx, {
          priceResolver: async (pool: string) => {
            if (priceCache.has(pool)) return priceCache.get(pool) as number;
            let p = 0;
            try { p = (await getActiveBin(t.ctx, pool)).price; } catch { p = 0; }
            priceCache.set(pool, p);
            return p;
          },
        });
        const byId = new Map(onChain.map((p) => [p.position, p]));
        return open.map((pos) => {
          const oc = byId.get(pos.id);
          const value = oc ? oc.currentValueSol + oc.unclaimedFeeQuote : 0;
          const pnlPct = pos.deploy_amount_sol > 0 && oc ? ((value - pos.deploy_amount_sol) / pos.deploy_amount_sol) * 100 : null;
          return {
            position: pos.id, pool: pos.pool, baseMint: pos.base_mint, strategy: pos.strategy,
            deployAmountSol: pos.deploy_amount_sol,
            inRange: oc?.inRange ?? null, currentValueSol: oc?.currentValueSol ?? null, pnlPct,
          };
        });
      },
    },
    get_wallet_balance: {
      description: "SOL + SPL token balances of the managed wallet.",
      inputSchema: {},
      handler: (t) => getWalletBalances(t.ctx),
    },
    get_active_bin: {
      description: "Current active bin + price for a pool.",
      inputSchema: { poolAddress: z.string() },
      handler: (t, a) => getActiveBin(t.ctx, a.poolAddress as string),
    },
    get_token_info: {
      description: "Jupiter token research (mcap, holders, organic score, audit bot/top-holder %).",
      inputSchema: { query: z.string() },
      handler: (t, a) => getTokenInfo(t.ctx, a.query as string),
    },
    get_token_narrative: {
      description: "ChainInsight narrative for a token mint.",
      inputSchema: { mint: z.string() },
      handler: (t, a) => getTokenNarrative(t.ctx, a.mint as string),
    },
    get_recent_decisions: {
      description: "Recent guardian/harness decisions (audit log).",
      inputSchema: { limit: z.number().int().positive().max(100).optional() },
      handler: async (t, a) => recentDecisions(t.db, (a.limit as number | undefined) ?? 20),
    },
    get_config: {
      description: "Current runtime config (guardian thresholds, etc.).",
      inputSchema: {},
      handler: async (t) => getConfig(t.db),
    },
    get_strategies: {
      description: "The strategy catalog: named LP strategies with stage, entry signals, and deploy recipe.",
      inputSchema: { executableOnly: z.boolean().optional() },
      handler: async (_t, a) => (a.executableOnly ? STRATEGIES.filter((s) => s.executableNow) : STRATEGIES),
    },
    get_sizing: {
      description: "Suggested capital stage + per-position SOL size for the wallet and configured sizing mode.",
      inputSchema: {},
      handler: async (t) => {
        const cfg = getConfig(t.db);
        let walletSol = 0;
        try {
          walletSol = (await getWalletBalances(t.ctx)).solBalance;
        } catch {
          walletSol = 0;
        }
        const suggestion = suggestSizing(walletSol, cfg);
        return {
          ...suggestion,
          caps: {
            maxWalletFraction: cfg.maxWalletFraction,
            lowMcapThreshold: cfg.lowMcapThreshold,
            lowMcapMaxSol: cfg.lowMcapMaxSol,
            maxPositionSol: cfg.maxPositionSol,
          },
        };
      },
    },

    check_entry: {
      description:
        "Entry economics gate: given a pool's 24h volume, fees-per-day (USD), TVL, and the intended position size (USD), returns whether the position clears the dead-pool volume floor AND the size-diluted daily fee-yield hurdle. Advisory — call before deploy. Read-only.",
      inputSchema: {
        vol24hUsd: z.number(),
        feePerDayUsd: z.number(),
        poolTvlUsd: z.number(),
        positionUsd: z.number(),
      },
      handler: async (t, a) => {
        const cfg = getConfig(t.db);
        return entryGate(
          {
            vol24hUsd: a.vol24hUsd as number,
            feePerDayUsd: a.feePerDayUsd as number,
            poolTvlUsd: a.poolTvlUsd as number,
            positionUsd: a.positionUsd as number,
          },
          {
            minEntryVol24hUsd: cfg.minEntryVol24hUsd,
            minEntryDailyYieldPct: cfg.minEntryDailyYieldPct,
          },
        );
      },
    },

    // ── Watchlist (pre-entry candidates) ──
    watch_add: {
      description:
        "Add a pool to the watchlist: a candidate that passed token-safety but failed entry timing (e.g. too thin to deploy now). Stores why it was blocked plus a 24h-volume re-entry trigger. Trigger defaults to the current minEntryVol24hUsd floor when omitted. Upsert (re-adding updates fields, keeps original added_at).",
      inputSchema: {
        pool: z.string(),
        token: z.string().optional(),
        baseMint: z.string().optional(),
        reason: z.string().optional(),
        triggerVol24hUsd: z.number().positive().optional(),
        note: z.string().optional(),
      },
      handler: async (t, a) => {
        const cfg = getConfig(t.db);
        watchAdd(
          t.db,
          {
            pool: a.pool as string,
            token: a.token as string | undefined,
            baseMint: a.baseMint as string | undefined,
            reason: a.reason as string | undefined,
            triggerVol24hUsd: (a.triggerVol24hUsd as number | undefined) ?? cfg.minEntryVol24hUsd,
            note: a.note as string | undefined,
          },
          Date.now(),
        );
        return { success: true };
      },
    },
    watch_remove: {
      description: "Remove a pool from the watchlist.",
      inputSchema: { pool: z.string() },
      handler: async (t, a) => {
        watchRemove(t.db, a.pool as string);
        return { success: true };
      },
    },
    list_watch: {
      description:
        "List watchlisted candidate pools with their entry triggers, why each was blocked, and last-checked time.",
      inputSchema: {},
      handler: async (t) => listWatch(t.db),
    },
    check_watch: {
      description:
        "Evaluate a watchlisted pool for re-entry. By default fetches the pool's LIVE 24h volume/TVL/fees from Meteora itself (no harness fetch needed) — just pass the pool and, to run the economics gate, positionUsd. Checks the volume trigger (vol ≥ stored threshold) and, when positionUsd is known, folds in the full check_entry gate (dead-pool floor + size-diluted yield hurdle), returning deployReady = triggered AND entry.ok. Pass vol24hUsd (and optionally feePerDayUsd/poolTvlUsd) to override the live fetch with manual numbers. Fail-safe: live fetch failure or bad data → not triggered / not deploy-ready. Updates last-checked timestamp.",
      inputSchema: {
        pool: z.string(),
        positionSol: z.number().optional(),
        positionUsd: z.number().optional(),
        vol24hUsd: z.number().optional(),
        feePerDayUsd: z.number().optional(),
        poolTvlUsd: z.number().optional(),
      },
      handler: async (t, a) => {
        const pool = a.pool as string;
        const item = getWatch(t.db, pool);
        if (!item) return { success: false, error: `not on watchlist: ${pool}` };
        const cfg = getConfig(t.db);
        touchWatch(t.db, pool, Date.now());

        // Source the economics: manual override when vol24hUsd is given, else live Meteora fetch.
        const manual = a.vol24hUsd !== undefined;
        let vol24hUsd: number;
        let feePerDayUsd: number | undefined;
        let poolTvlUsd: number | undefined;
        let source: "manual" | "live";
        if (manual) {
          vol24hUsd = a.vol24hUsd as number;
          feePerDayUsd = a.feePerDayUsd as number | undefined;
          poolTvlUsd = a.poolTvlUsd as number | undefined;
          source = "manual";
        } else {
          const live = await getPoolMetrics24h(t.ctx, pool);
          if (!live) {
            return {
              pool,
              token: item.token,
              source: "live",
              triggered: false,
              reason: "live pool metrics unavailable",
              triggerVol24hUsd: item.trigger_vol24h_usd,
              reasonBlocked: item.reason,
              entry: null,
              deployReady: false,
            };
          }
          vol24hUsd = live.vol24hUsd;
          feePerDayUsd = live.feePerDayUsd;
          poolTvlUsd = live.tvlUsd;
          source = "live";
        }

        const trigger = evalWatchTrigger(vol24hUsd, item.trigger_vol24h_usd);

        // Resolve the position size in USD for the economics gate: explicit
        // positionUsd wins; otherwise convert positionSol (the unit get_sizing
        // returns) via the live SOL/USD price. Fail-safe: no usable size → no entry.
        let positionUsd = a.positionUsd as number | undefined;
        const positionSol = a.positionSol as number | undefined;
        let solPriceUsd: number | undefined;
        if (positionUsd === undefined && positionSol !== undefined) {
          const p = (await getTokenInfo(t.ctx, SOL_MINT))[0]?.price;
          if (typeof p === "number" && Number.isFinite(p) && p > 0) {
            solPriceUsd = p;
            positionUsd = positionSol * p;
          }
        }
        const canEntry =
          positionUsd !== undefined && feePerDayUsd !== undefined && poolTvlUsd !== undefined;
        const entry = canEntry
          ? entryGate(
              { vol24hUsd, feePerDayUsd: feePerDayUsd as number, poolTvlUsd: poolTvlUsd as number, positionUsd: positionUsd as number },
              { minEntryVol24hUsd: cfg.minEntryVol24hUsd, minEntryDailyYieldPct: cfg.minEntryDailyYieldPct },
            )
          : null;

        return {
          pool,
          token: item.token,
          source,
          vol24hUsd,
          triggered: trigger.triggered,
          reason: trigger.reason,
          triggerVol24hUsd: item.trigger_vol24h_usd,
          reasonBlocked: item.reason,
          positionUsd: positionUsd ?? null,
          solPriceUsd: solPriceUsd ?? null,
          entry, // null when no position size supplied (volume-only pre-filter)
          deployReady: trigger.triggered && entry !== null && entry.ok,
        };
      },
    },

    // ── Config / state ──
    update_config: {
      description: "Update one runtime config key (e.g. slPct, sizingMode, oorWaitMinutes).",
      inputSchema: { key: z.string(), value: z.union([z.number(), z.string()]) },
      handler: async (t, a) => {
        const key = a.key as string;
        if (!(key in DEFAULT_CONFIG)) return { success: false, error: `unknown config key: ${key}` };
        const value = a.value;
        if (key === "sizingMode") {
          if (value !== "flat" && value !== "compound") {
            return { success: false, error: "sizingMode must be 'flat' or 'compound'" };
          }
        } else if (typeof (DEFAULT_CONFIG as unknown as Record<string, unknown>)[key] === "number") {
          if (typeof value !== "number" || !Number.isFinite(value)) {
            return { success: false, error: `${key} must be a finite number` };
          }
        }
        setConfig(t.db, key as keyof RuntimeConfig, value as RuntimeConfig[keyof RuntimeConfig]);
        return { success: true, key, value };
      },
    },
    get_screening_config: {
      description: "Get the current pool-screening filter config (merged over defaults).",
      inputSchema: {},
      handler: async (t) => getScreeningConfig(t.db),
    },
    update_screening_config: {
      description: "Update one pool-screening filter key (e.g. minMcap, maxTvl, minHolders, blockedLaunchpads, timeframe). Affects what screen_pools returns.",
      inputSchema: {
        key: z.string(),
        value: z.union([z.number(), z.string(), z.boolean(), z.null(), z.array(z.string())]),
      },
      handler: async (t, a) => {
        const key = a.key as string;
        const v = validateScreeningValue(key, a.value);
        if (!v.ok) return { success: false, error: v.error };
        setScreeningConfig(t.db, key as keyof ScreeningConfig, v.value as ScreeningConfig[keyof ScreeningConfig]);
        return { success: true, key, value: v.value };
      },
    },
    blacklist_add: {
      description: "Blacklist a token mint (excluded from screening).",
      inputSchema: { mint: z.string(), reason: z.string().optional() },
      handler: async (t, a) => { blacklistAdd(t.db, a.mint as string, (a.reason as string) ?? "", Date.now()); return { success: true }; },
    },
    blacklist_remove: {
      description: "Remove a token mint from the blacklist.",
      inputSchema: { mint: z.string() },
      handler: async (t, a) => { blacklistRemove(t.db, a.mint as string); return { success: true }; },
    },
    blocklist_add: {
      description: "Blocklist a deployer wallet (excluded from screening).",
      inputSchema: { wallet: z.string(), reason: z.string().optional() },
      handler: async (t, a) => { blocklistAdd(t.db, a.wallet as string, (a.reason as string) ?? "", Date.now()); return { success: true }; },
    },
    blocklist_remove: {
      description: "Remove a deployer wallet from the blocklist.",
      inputSchema: { wallet: z.string() },
      handler: async (t, a) => { blocklistRemove(t.db, a.wallet as string); return { success: true }; },
    },

    // ── Write / lifecycle (mutex + audit) ──
    deploy_position: {
      description: "Open a DLMM position around the active bin and add SOL liquidity. Pass strategyId (a catalog name, e.g. tight_range_spot / spot_on_dump / retrace_bid_ask / spot_wide) to derive the strategy enum + range automatically — no manual mapping. Managed (bid_ask_flip → deploy_flip) and token-side (token_side → deploy_token_side) strategies are rejected with a pointer. Omit strategyId to set strategy/bins manually.",
      inputSchema: {
        poolAddress: z.string(), baseMint: z.string(),
        strategyId: z.string().optional(), strategy: STRATEGY.default("spot"),
        amountSol: z.number().positive(), mcap: z.number(), binsBelow: z.number().int().nonnegative().default(10),
        binsAbove: z.number().int().nonnegative().default(10), reason: z.string().optional(),
        rangePctLower: z.number().optional(),
        rangePctUpper: z.number().optional(),
      },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          // A catalog strategyId (e.g. tight_range_spot) supplies the raw SDK
          // strategy enum + range, so the harness need not map names by hand.
          // The position row stores the catalog id (provenance); deploy_params
          // keeps the enum the guardian needs for OOR redeploy. Resolved before
          // the size guard so a wrong-tool strategy fails fast and clearly.
          let strategy = a.strategy as "spot" | "curve" | "bid_ask";
          let strategyLabel: string = strategy;
          let binsBelow = a.binsBelow as number;
          let binsAbove = a.binsAbove as number;
          let rangeLo = a.rangePctLower as number | undefined;
          let rangeHi = a.rangePctUpper as number | undefined;
          const strategyId = a.strategyId as string | undefined;
          if (strategyId !== undefined) {
            const def = STRATEGIES.find((s) => s.id === strategyId);
            if (!def) {
              return { success: false, error: `unknown strategyId: ${strategyId}. valid: ${STRATEGIES.map((s) => s.id).join(", ")}` };
            }
            if (def.managed) return { success: false, error: `${strategyId} is a managed flip — use deploy_flip` };
            if (def.side === "token") return { success: false, error: `${strategyId} is token-side — use deploy_token_side` };
            strategy = def.strategyType;
            strategyLabel = def.id;
            binsBelow = def.range.binsBelow;
            binsAbove = def.range.binsAbove;
            if (rangeLo === undefined && rangeHi === undefined && def.range.rangePct) {
              rangeLo = def.range.rangePct.lowerPct;
              rangeHi = def.range.rangePct.upperPct;
            }
          }
          let walletSol = 0;
          try {
            walletSol = (await getWalletBalances(t.ctx)).solBalance;
          } catch {
            walletSol = 0;
          }
          const guard = sizingGuard(a.amountSol as number, a.mcap as number, walletSol, getConfig(t.db));
          if (!guard.ok) {
            appendDecision(t.db, {
              ts: now, actor: "harness", action: "deploy_position", pool: a.poolAddress as string,
              position_id: null, summary: "deploy refused", reason: guard.reason ?? "size guard",
              metrics: { amountSol: a.amountSol as number, mcap: a.mcap as number, refused: true },
            });
            return { success: false, error: guard.reason };
          }
          if (rangeLo !== undefined && rangeHi !== undefined) {
            if (!Number.isFinite(rangeLo) || !Number.isFinite(rangeHi) || rangeLo >= rangeHi) {
              return { success: false, error: "invalid rangePct (need finite lowerPct < upperPct)" };
            }
            try {
              const r = await computeBinRange(t.ctx, a.poolAddress as string, rangeLo, rangeHi);
              binsBelow = r.binsBelow;
              binsAbove = r.binsAbove;
            } catch (e) {
              return { success: false, error: e instanceof Error ? e.message : String(e) };
            }
          }
          const res = await deployPosition(t.ctx, {
            poolAddress: a.poolAddress as string, strategy,
            amountSol: a.amountSol as number, binsBelow, binsAbove,
          });
          const posId = res.position ?? (t.ctx.paper ? paperId(a.poolAddress as string, now) : undefined);
          if (res.success && posId && persistsState(t.ctx)) {
            const deployPriceSol = t.ctx.paper ? await paperDeployPrice(t.ctx, a.poolAddress as string) : undefined;
            insertPosition(t.db, {
              id: posId, pool: a.poolAddress as string, base_mint: a.baseMint as string, quote_mint: SOL_MINT,
              strategy: strategyLabel, bin_lower: res.lowerBinId ?? 0, bin_upper: res.upperBinId ?? 0,
              deploy_amount_sol: a.amountSol as number,
              deploy_params: { strategy, binsBelow, binsAbove, amountSol: a.amountSol, deployPriceSol },
              deployed_at: now,
            });
            recordDeploy(t.db, a.poolAddress as string, now);
          }
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "deploy_position", pool: a.poolAddress as string,
            position_id: posId ?? null, summary: res.success ? "deployed" : "deploy failed",
            reason: (a.reason as string) ?? "", metrics: { amountSol: a.amountSol as number, dryRun: t.ctx.dryRun, paper: t.ctx.paper, success: res.success },
          });
          return res;
        }),
    },
    close_position: {
      description: "Close a position (remove liquidity + claim) and swap base→SOL.",
      inputSchema: { positionAddress: z.string(), poolAddress: z.string().optional(), baseMint: z.string().optional(), reason: z.string().optional() },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          const row = getPosition(t.db, a.positionAddress as string);
          const pool = (a.poolAddress as string) ?? row?.pool;
          const baseMint = (a.baseMint as string) ?? row?.base_mint;
          if (!pool || !baseMint) return { success: false, error: "unknown pool/baseMint; pass poolAddress and baseMint" };
          const res = await closePosition(t.ctx, { positionAddress: a.positionAddress as string, poolAddress: pool, baseMint });
          if (res.success && persistsState(t.ctx)) dbClosePosition(t.db, a.positionAddress as string, now);
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "close_position", pool, position_id: a.positionAddress as string,
            summary: res.success ? "closed" : "close failed", reason: (a.reason as string) ?? "",
            metrics: { dryRun: t.ctx.dryRun, success: res.success },
          });
          return res;
        }),
    },
    claim_fees: {
      description: "Claim accrued fees for a position.",
      inputSchema: { positionAddress: z.string(), poolAddress: z.string().optional() },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          const row = getPosition(t.db, a.positionAddress as string);
          const pool = (a.poolAddress as string) ?? row?.pool;
          if (!pool) return { success: false, error: "unknown pool; pass poolAddress" };
          const res = await claimFees(t.ctx, { positionAddress: a.positionAddress as string, poolAddress: pool });
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "claim_fees", pool, position_id: a.positionAddress as string,
            summary: res.success ? "claimed" : "claim failed", reason: "", metrics: { dryRun: t.ctx.dryRun, success: res.success },
          });
          return res;
        }),
    },
    swap_token: {
      description: "Swap one token for another via Jupiter.",
      inputSchema: { inputMint: z.string(), outputMint: z.string(), amount: z.number().positive(), slippageBps: z.number().int().optional() },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const res = await swapToken(t.ctx, {
            inputMint: a.inputMint as string, outputMint: a.outputMint as string,
            amount: a.amount as number, slippageBps: a.slippageBps as number | undefined,
          });
          appendDecision(t.db, {
            ts: Date.now(), actor: "harness", action: "swap_token", pool: null, position_id: null,
            summary: res.success ? "swapped" : "swap failed", reason: "",
            metrics: { amount: a.amount as number, dryRun: t.ctx.dryRun, success: res.success },
          });
          return res;
        }),
    },
    deploy_flip: {
      description: "Deploy a managed bid-ask flip: SOL bid-leg below the active bin; the guardian flips it as price passes through the range.",
      inputSchema: {
        poolAddress: z.string(),
        baseMint: z.string(),
        amountSol: z.number().positive(),
        mcap: z.number(),
        binsBelow: z.number().int().positive().optional(),
        reason: z.string().optional(),
      },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          let walletSol = 0;
          try {
            walletSol = (await getWalletBalances(t.ctx)).solBalance;
          } catch {
            walletSol = 0;
          }
          const guard = sizingGuard(a.amountSol as number, a.mcap as number, walletSol, getConfig(t.db));
          if (!guard.ok) {
            appendDecision(t.db, {
              ts: now, actor: "harness", action: "deploy_flip", pool: a.poolAddress as string,
              position_id: null, summary: "deploy refused", reason: guard.reason ?? "size guard",
              metrics: { amountSol: a.amountSol as number, mcap: a.mcap as number, refused: true },
            });
            return { success: false, error: guard.reason };
          }
          const span = (a.binsBelow as number | undefined) ?? 20;
          const res = await deployPosition(t.ctx, {
            poolAddress: a.poolAddress as string, strategy: "bid_ask", amountSol: a.amountSol as number, binsBelow: span, binsAbove: 0,
          });
          const posId = res.position ?? (t.ctx.paper ? paperId(a.poolAddress as string, now) : undefined);
          if (res.success && posId && persistsState(t.ctx)) {
            const deployPriceSol = t.ctx.paper ? await paperDeployPrice(t.ctx, a.poolAddress as string) : undefined;
            insertPosition(t.db, {
              id: posId, pool: a.poolAddress as string, base_mint: a.baseMint as string, quote_mint: SOL_MINT,
              strategy: "bid_ask_flip", bin_lower: res.lowerBinId ?? 0, bin_upper: res.upperBinId ?? 0,
              deploy_amount_sol: a.amountSol as number,
              deploy_params: { managed: "bid_ask_flip", leg: "sol", flipCount: 0, span, baseMint: a.baseMint, deployPriceSol },
              deployed_at: now,
            });
            recordDeploy(t.db, a.poolAddress as string, now);
          }
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "deploy_flip", pool: a.poolAddress as string,
            position_id: posId ?? null, summary: res.success ? "flip deployed" : "deploy failed",
            reason: (a.reason as string) ?? "", metrics: { amountSol: a.amountSol as number, dryRun: t.ctx.dryRun, paper: t.ctx.paper, success: res.success },
          });
          return res;
        }),
    },
    deploy_token_side: {
      description: "Deploy an already-bought token single-side above the active bin (token-only liquidity).",
      inputSchema: {
        poolAddress: z.string(),
        baseMint: z.string(),
        amountBase: z.number().positive(),
        costSol: z.number().positive(),
        binsAbove: z.number().int().positive().optional(),
        rangePctUpper: z.number().optional(),
        reason: z.string().optional(),
      },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          let binsAbove = (a.binsAbove as number | undefined) ?? 20;
          if (a.rangePctUpper !== undefined) {
            if (!Number.isFinite(a.rangePctUpper as number) || (a.rangePctUpper as number) <= 0) {
              return { success: false, error: "invalid rangePctUpper (need finite > 0)" };
            }
            try {
              binsAbove = (await computeBinRange(t.ctx, a.poolAddress as string, 0, a.rangePctUpper as number)).binsAbove;
            } catch (e) {
              return { success: false, error: e instanceof Error ? e.message : String(e) };
            }
          }
          const res = await deployPosition(t.ctx, {
            poolAddress: a.poolAddress as string,
            strategy: "spot",
            amountSol: 0,
            amountBase: a.amountBase as number,
            binsBelow: 0,
            binsAbove,
          });
          const posId = res.position ?? (t.ctx.paper ? paperId(a.poolAddress as string, now) : undefined);
          if (res.success && posId && persistsState(t.ctx)) {
            const deployPriceSol = t.ctx.paper ? await paperDeployPrice(t.ctx, a.poolAddress as string) : undefined;
            insertPosition(t.db, {
              id: posId, pool: a.poolAddress as string, base_mint: a.baseMint as string, quote_mint: SOL_MINT,
              strategy: "token_side", bin_lower: res.lowerBinId ?? 0, bin_upper: res.upperBinId ?? 0,
              deploy_amount_sol: a.costSol as number,
              deploy_params: { side: "token", binsAbove, amountBase: a.amountBase, costSol: a.costSol, deployPriceSol },
              deployed_at: now,
            });
            recordDeploy(t.db, a.poolAddress as string, now);
          }
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "deploy_token_side", pool: a.poolAddress as string,
            position_id: posId ?? null, summary: res.success ? "token-side deployed" : "deploy failed",
            reason: (a.reason as string) ?? "", metrics: { amountBase: a.amountBase as number, costSol: a.costSol as number, dryRun: t.ctx.dryRun, paper: t.ctx.paper, success: res.success },
          });
          return res;
        }),
    },
  };
}
