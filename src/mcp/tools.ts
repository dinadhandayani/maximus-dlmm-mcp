import { z } from "zod";
import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { SOL_MINT, persistsState } from "../chain/context.js";
import { paperId, PAPER_PREFIX } from "../guardian/paper.js";
import { unclaimedFeeSol } from "../guardian/state.js";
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
import { buildScreeningContext } from "../screening/context.js";
import { discoverEnrichedPools, type DiscoverFilterArgs } from "../screening/discovery.js";
import { getTokenInfo, getTokenNarrative } from "../screening/token.js";
import { listOpenPositions, getPosition, insertPosition, closePosition as dbClosePosition, incrementClaimedFees } from "../db/repos/positions.js";
import { recordDeploy } from "../db/repos/poolMemory.js";
import { appendDecision, recentDecisions } from "../db/repos/decisions.js";
import { getConfig, setConfig, DEFAULT_CONFIG, type RuntimeConfig } from "../db/repos/config.js";
import { getScreeningConfig, setScreeningConfig, validateScreeningValue } from "../db/repos/screeningConfig.js";
import type { ScreeningConfig } from "../screening/types.js";
import { blacklistAdd, blacklistRemove, blocklistAdd, blocklistRemove } from "../db/repos/lists.js";
import { watchAdd, watchRemove, listWatch, getWatch, touchWatch } from "../db/repos/watchlist.js";
import { evalWatchTrigger } from "../strategy/watchTrigger.js";
import { getPoolMetrics24h, getPoolVolume, poolMetricsLogFragment } from "../screening/feeMetrics.js";
import { STRATEGIES } from "../strategy/catalog.js";
import { suggestSizing, sizingGuard } from "../strategy/sizing.js";
import { entryGate } from "../strategy/entry.js";
import { upsertJournal, recentJournals } from "../db/repos/journals.js";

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
    screening_context: {
      description:
        "One-shot screening prefetch bundle for the cron runner: wallet free SOL, sizing + caps, the active entry/guardian gate thresholds, and a compact ranked pool shortlist (verbose priceTrend/score dropped). Replaces the get_wallet_balance + get_sizing + get_config + screen_pools round-trip.",
      inputSchema: { limit: z.number().int().positive().max(50).optional() },
      handler: (t, a) => buildScreeningContext(t.ctx, t.db, { limit: a.limit as number | undefined }),
    },
    discover_meteora_pools: {
      description:
        "Agent autonomous discovery: fetch Meteora pools + GMGN enrichment + ChainInsight narrative. Agent-specified filters (NO config from DB). Auto-excludes DB state: positions, cooldowns, blacklist, blocklist, watchlist.",
      inputSchema: {
        timeframe: z.string().optional().describe("5m, 1h, 24h, 7d"),
        category: z.string().optional().describe("trending, top, all"),
        limit: z.number().int().positive().max(100).optional(),
        minTvl: z.number().optional(),
        maxTvl: z.number().optional(),
        minVolume: z.number().optional(),
        minMcap: z.number().optional(),
        maxMcap: z.number().optional(),
        minHolders: z.number().optional(),
        minBinStep: z.number().optional(),
        maxBinStep: z.number().optional(),
        maxVolatility: z.number().optional(),
        minFeeActiveTvlRatio: z.number().optional(),
        solQuoteOnly: z.boolean().optional(),
        excludeCriticalWarnings: z.boolean().optional(),
        excludeSupplyConcentration: z.boolean().optional(),
      },
      handler: (t, a) => discoverEnrichedPools(t.ctx, t.db, a as DiscoverFilterArgs),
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
      description:
        "Current runtime config (guardian thresholds, etc.). Exit knobs: slPct (stop-loss, negative), takeProfitPct (hard TP, 0=off), trailingDropPct (trailing drop from peak), trailingActivationPct (peak floor before trailing arms, 0=any positive peak), oorWaitMinutes (rebalance), oorAllQuoteWaitMinutes (all-SOL close), oorAllBaseWaitMinutes (all-token close), lowYieldThreshold.",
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
        "Add a pool to the watchlist: a candidate that passed token-safety but failed entry timing (e.g. too thin to deploy now). Stores why it was blocked plus a short-window volume re-entry trigger (default 1h). Trigger defaults to the current minEntryVol1hUsd floor when omitted. Upsert (re-adding updates fields, keeps original added_at).",
      inputSchema: {
        pool: z.string(),
        token: z.string().optional(),
        baseMint: z.string().optional(),
        reason: z.string().optional(),
        triggerVolUsd: z.number().positive().optional(),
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
            triggerVolUsd: (a.triggerVolUsd as number | undefined) ?? cfg.minEntryVol1hUsd,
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
        "Evaluate a watchlisted pool for re-entry. The volume trigger uses the configured short window (default 1h) via a self-fetch — pass triggerVolUsd to override the live trigger fetch. The economics gate uses 24h metrics — pass vol24hUsd (and optionally feePerDayUsd/poolTvlUsd) to override the 24h fetch. Pass positionUsd (or positionSol) to run the full entry economics gate. deployReady = triggered AND entry.ok. Fail-safe: live fetch failure or bad data → not triggered / not deploy-ready. Updates last-checked timestamp.",
      inputSchema: {
        pool: z.string(),
        positionSol: z.number().optional(),
        positionUsd: z.number().optional(),
        triggerVolUsd: z.number().optional(),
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

        // Economics (24h) for the entry gate: manual override or live fetch.
        const econManual = a.vol24hUsd !== undefined;
        let vol24hUsd: number | null;
        let feePerDayUsd: number | undefined;
        let poolTvlUsd: number | undefined;
        let source: "manual" | "live";
        if (econManual) {
          vol24hUsd = a.vol24hUsd as number;
          feePerDayUsd = a.feePerDayUsd as number | undefined;
          poolTvlUsd = a.poolTvlUsd as number | undefined;
          source = "manual";
        } else {
          const live = await getPoolMetrics24h(t.ctx, pool);
          if (live) {
            vol24hUsd = live.vol24hUsd;
            feePerDayUsd = live.feePerDayUsd;
            poolTvlUsd = live.tvlUsd;
          } else {
            vol24hUsd = null;
          }
          source = "live";
        }

        // Trigger volume over the configured SHORT window: manual override or live fetch.
        const curTriggerVolUsd =
          a.triggerVolUsd !== undefined
            ? (a.triggerVolUsd as number)
            : await getPoolVolume(t.ctx, pool, cfg.triggerTimeframe);
        const trigger =
          a.triggerVolUsd === undefined && curTriggerVolUsd === null
            ? { triggered: false, reason: "live trigger volume unavailable" }
            : evalWatchTrigger(curTriggerVolUsd ?? NaN, item.trigger_vol_usd);

        // Resolve the position size in USD for the economics gate.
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
          vol24hUsd !== null && positionUsd !== undefined && feePerDayUsd !== undefined && poolTvlUsd !== undefined;
        const entry = canEntry
          ? entryGate(
              { vol24hUsd: vol24hUsd as number, feePerDayUsd: feePerDayUsd as number, poolTvlUsd: poolTvlUsd as number, positionUsd: positionUsd as number },
              { minEntryVol24hUsd: cfg.minEntryVol24hUsd, minEntryDailyYieldPct: cfg.minEntryDailyYieldPct },
            )
          : null;

        return {
          pool,
          token: item.token,
          source,
          vol24hUsd,
          triggerTimeframe: cfg.triggerTimeframe,
          curTriggerVolUsd: curTriggerVolUsd ?? null,
          triggered: trigger.triggered,
          reason: trigger.reason,
          triggerVolUsd: item.trigger_vol_usd,
          reasonBlocked: item.reason,
          positionUsd: positionUsd ?? null,
          solPriceUsd: solPriceUsd ?? null,
          entry,
          deployReady: trigger.triggered && entry !== null && entry.ok,
        };
      },
    },

    // ── Config / state ──
    update_config: {
      description: "Update one runtime config key (e.g. slPct, takeProfitPct, trailingDropPct, trailingActivationPct, sizingMode, oorWaitMinutes, oorAllQuoteWaitMinutes, oorAllBaseWaitMinutes).",
      inputSchema: { key: z.string(), value: z.union([z.number(), z.string()]) },
      handler: async (t, a) => {
        const key = a.key as string;
        if (!(key in DEFAULT_CONFIG)) return { success: false, error: `unknown config key: ${key}` };
        let value = a.value;
        if (key === "sizingMode") {
          if (value !== "flat" && value !== "compound") {
            return { success: false, error: "sizingMode must be 'flat' or 'compound'" };
          }
        } else if (typeof (DEFAULT_CONFIG as unknown as Record<string, unknown>)[key] === "number") {
          // Harnesses sometimes send numeric values as strings ("5"). Coerce a
          // numeric string to a number, but NEVER store the raw string — a string
          // in a numeric key once silently disabled stop-loss (anti-poison).
          if (typeof value === "string" && value.trim() !== "") value = Number(value);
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
      description: "Open a DLMM position around the active bin and add SOL liquidity.",
      inputSchema: {
        poolAddress: z.string(), baseMint: z.string(), strategy: STRATEGY.default("spot"),
        amountSol: z.number().positive(), mcap: z.number(), binsBelow: z.number().int().nonnegative().default(10),
        binsAbove: z.number().int().nonnegative().default(10), reason: z.string().optional(),
        rangePctLower: z.number().optional(),
        rangePctUpper: z.number().optional(),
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
              ts: now, actor: "harness", action: "deploy_position", pool: a.poolAddress as string,
              position_id: null, summary: "deploy refused", reason: guard.reason ?? "size guard",
              metrics: { amountSol: a.amountSol as number, mcap: a.mcap as number, refused: true },
            });
            return { success: false, error: guard.reason };
          }
          let binsBelow = a.binsBelow as number;
          let binsAbove = a.binsAbove as number;
          if (a.rangePctLower !== undefined && a.rangePctUpper !== undefined) {
            const lo = a.rangePctLower as number;
            const hi = a.rangePctUpper as number;
            if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) {
              return { success: false, error: "invalid rangePct (need finite lowerPct < upperPct)" };
            }
            try {
              const r = await computeBinRange(t.ctx, a.poolAddress as string, lo, hi);
              binsBelow = r.binsBelow;
              binsAbove = r.binsAbove;
            } catch (e) {
              return { success: false, error: e instanceof Error ? e.message : String(e) };
            }
          }
          const res = await deployPosition(t.ctx, {
            poolAddress: a.poolAddress as string, strategy: a.strategy as "spot" | "curve" | "bid_ask",
            amountSol: a.amountSol as number, binsBelow, binsAbove,
          });
          const posId = res.position ?? (t.ctx.paper ? paperId(a.poolAddress as string, now) : undefined);
          if (res.success && posId && persistsState(t.ctx)) {
            const deployPriceSol = t.ctx.paper ? await paperDeployPrice(t.ctx, a.poolAddress as string) : undefined;
            insertPosition(t.db, {
              id: posId, pool: a.poolAddress as string, base_mint: a.baseMint as string, quote_mint: SOL_MINT,
              strategy: a.strategy as string, bin_lower: res.lowerBinId ?? 0, bin_upper: res.upperBinId ?? 0,
              deploy_amount_sol: a.amountSol as number,
              deploy_params: { strategy: a.strategy, binsBelow, binsAbove, amountSol: a.amountSol, deployPriceSol },
              deployed_at: now,
            });
            recordDeploy(t.db, a.poolAddress as string, now);
          }
          const poolMx = await poolMetricsLogFragment(t.ctx, a.poolAddress as string);
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "deploy_position", pool: a.poolAddress as string,
            position_id: posId ?? null, summary: res.success ? "deployed" : "deploy failed",
            reason: (a.reason as string) ?? "", metrics: { amountSol: a.amountSol as number, dryRun: t.ctx.dryRun, paper: t.ctx.paper, success: res.success, ...poolMx },
          });
          return res;
        }),
    },
    deploy_position_primitive: {
      description:
        "Primitive DLMM position deploy. NO sizingGuard, NO config validation — agent pre-validates all requirements. Pure: validate form → compute bins → sign tx → persist. Actor logged as 'agent'.",
      inputSchema: {
        poolAddress: z.string(),
        baseMint: z.string(),
        strategy: STRATEGY.default("spot"),
        amountSol: z.number().positive(),
        binsBelow: z.number().int().nonnegative().default(10),
        binsAbove: z.number().int().nonnegative().default(10),
        rangePctLower: z.number().optional(),
        rangePctUpper: z.number().optional(),
        reason: z.string().optional(),
      },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          let binsBelow = a.binsBelow as number;
          let binsAbove = a.binsAbove as number;
          if (a.rangePctLower !== undefined && a.rangePctUpper !== undefined) {
            const lo = a.rangePctLower as number;
            const hi = a.rangePctUpper as number;
            if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) {
              return { success: false, error: "invalid rangePct (need finite lowerPct < upperPct)" };
            }
            try {
              const r = await computeBinRange(t.ctx, a.poolAddress as string, lo, hi);
              binsBelow = r.binsBelow;
              binsAbove = r.binsAbove;
            } catch (e) {
              return { success: false, error: e instanceof Error ? e.message : String(e) };
            }
          }
          const res = await deployPosition(t.ctx, {
            poolAddress: a.poolAddress as string,
            strategy: a.strategy as "spot" | "curve" | "bid_ask",
            amountSol: a.amountSol as number,
            binsBelow,
            binsAbove,
          });
          const posId = res.position ?? (t.ctx.paper ? paperId(a.poolAddress as string, now) : undefined);
          if (res.success && posId && persistsState(t.ctx)) {
            const deployPriceSol = t.ctx.paper ? await paperDeployPrice(t.ctx, a.poolAddress as string) : undefined;
            insertPosition(t.db, {
              id: posId,
              pool: a.poolAddress as string,
              base_mint: a.baseMint as string,
              quote_mint: SOL_MINT,
              strategy: a.strategy as string,
              bin_lower: res.lowerBinId ?? 0,
              bin_upper: res.upperBinId ?? 0,
              deploy_amount_sol: a.amountSol as number,
              deploy_params: { strategy: a.strategy, binsBelow, binsAbove, amountSol: a.amountSol, deployPriceSol },
              deployed_at: now,
            });
            recordDeploy(t.db, a.poolAddress as string, now);
          }
          const poolMx = await poolMetricsLogFragment(t.ctx, a.poolAddress as string);
          appendDecision(t.db, {
            ts: now,
            actor: "agent",
            action: "deploy_position_primitive",
            pool: a.poolAddress as string,
            position_id: posId ?? null,
            summary: res.success ? "deployed (primitive)" : "deploy failed (primitive)",
            reason: (a.reason as string) ?? "",
            metrics: { amountSol: a.amountSol as number, dryRun: t.ctx.dryRun, paper: t.ctx.paper, success: res.success, ...poolMx },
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
          const ccfg = getConfig(t.db);
          const res = await closePosition(t.ctx, {
            positionAddress: a.positionAddress as string,
            poolAddress: pool,
            baseMint,
            settle: { attempts: ccfg.swapSettleAttempts, delayMs: ccfg.swapSettleMs },
          });
          if (res.success && persistsState(t.ctx)) dbClosePosition(t.db, a.positionAddress as string, now);
          const poolMx = await poolMetricsLogFragment(t.ctx, pool);
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "close_position", pool, position_id: a.positionAddress as string,
            summary: res.success ? "closed" : "close failed", reason: (a.reason as string) ?? "",
            metrics: { dryRun: t.ctx.dryRun, success: res.success, ...poolMx },
          });
          return res;
        }),
    },
    claim_fees: {
      description: "Claim accrued fees for a position.",
      inputSchema: { positionAddress: z.string(), poolAddress: z.string().optional(), skipSwap: z.boolean().optional() },
      handler: (t, a) =>
        t.mutex.runExclusive(async () => {
          const now = Date.now();
          const posId = a.positionAddress as string;
          const row = getPosition(t.db, posId);
          const pool = (a.poolAddress as string) ?? row?.pool;
          if (!pool) return { success: false, error: "unknown pool; pass poolAddress" };

          // Value the unclaimed fees BEFORE claiming, so the self-record fallback
          // can fold them and a claim never fabricates a loss. Real positions
          // only (paper has no on-chain fee state; pure dry-run records nothing).
          let claimDelta = 0;
          if (persistsState(t.ctx) && !posId.startsWith(PAPER_PREFIX)) {
            try {
              const ocs = await getOnChainPositions(t.ctx, {
                priceResolver: async () => {
                  try {
                    const bin = await getActiveBin(t.ctx, pool);
                    return bin.price > 0 ? bin.price : 0;
                  } catch {
                    return 0;
                  }
                },
              });
              const oc = ocs.find((p) => p.position === posId);
              if (oc) claimDelta = unclaimedFeeSol(oc);
            } catch {
              claimDelta = 0;
            }
          }

          const cfg = getConfig(t.db);
          const res = await claimFees(t.ctx, {
            positionAddress: posId,
            poolAddress: pool,
            baseMint: row?.base_mint,
            skipSwap: a.skipSwap as boolean | undefined,
            minSwapSol: cfg.minSwapSol,
            settle: { attempts: cfg.swapSettleAttempts, delayMs: cfg.swapSettleMs },
          });
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "claim_fees", pool, position_id: posId,
            summary: res.success ? "claimed" : "claim failed", reason: "",
            metrics: { dryRun: t.ctx.dryRun, success: res.success, autoSwapped: res.autoSwapped ?? false, solReceived: res.solReceived ?? 0 },
          });
          if (res.success && res.claimed !== false && persistsState(t.ctx) && claimDelta > 0) {
            incrementClaimedFees(t.db, posId, claimDelta);
          }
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
          const poolMx = await poolMetricsLogFragment(t.ctx, a.poolAddress as string);
          appendDecision(t.db, {
            ts: now, actor: "harness", action: "deploy_token_side", pool: a.poolAddress as string,
            position_id: posId ?? null, summary: res.success ? "token-side deployed" : "deploy failed",
            reason: (a.reason as string) ?? "", metrics: { amountBase: a.amountBase as number, costSol: a.costSol as number, dryRun: t.ctx.dryRun, paper: t.ctx.paper, success: res.success, ...poolMx },
          });
          return res;
        }),
    },

    // ── Journal ──
    write_journal: {
      description: "Write a daily journal entry (wins, losses, patterns, lessons, market context). Used by the LEARN cycle to record daily trading analysis. Upserts by date — one journal per day.",
      inputSchema: {
        date: z.string().describe("Date in YYYY-MM-DD format (WIB timezone)"),
        wins: z.string().describe("What went right today — specific tokens, strategies, why"),
        losses: z.string().describe("What went wrong — specific failures, reasons"),
        patterns: z.string().describe("Cross-trade patterns observed — which traits/strategies/timings win or lose"),
        lessons: z.string().describe("Concrete, actionable rules for next screening cycle"),
        market_ctx: z.string().describe("Market conditions — SOL trend, meme season, narrative rotation"),
      },
      handler: async (t, a) => {
        upsertJournal(t.db, {
          date: a.date as string,
          wins: a.wins as string,
          losses: a.losses as string,
          patterns: a.patterns as string,
          lessons: a.lessons as string,
          market_ctx: a.market_ctx as string,
        });
        return { success: true, date: a.date };
      },
    },

    get_journals: {
      description: "Get recent journal entries (last N days). Used by screening to inject past lessons into context.",
      inputSchema: { limit: z.number().optional().default(7) },
      handler: async (t, a) => {
        const journals = recentJournals(t.db, a.limit as number);
        return { journals };
      },
    },
  };
}
