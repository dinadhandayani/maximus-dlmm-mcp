import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { seedDefaults, getConfig, setConfig } from "../../src/db/repos/config.js";
import { getPosition } from "../../src/db/repos/positions.js";
import { isBlacklisted } from "../../src/db/repos/lists.js";
import { recentDecisions } from "../../src/db/repos/decisions.js";
import { buildTools } from "../../src/mcp/tools.js";
import { createMutex } from "../../src/guardian/mutex.js";
import { makeTestContext } from "../helpers/chain.js";
import type { ChainContext } from "../../src/chain/context.js";
import { SOL_MINT } from "../../src/chain/context.js";
import * as claimMod from "../../src/chain/claim.js";

let db: Database;
let tools: ReturnType<typeof buildTools>;
beforeEach(() => {
  db = openDb(":memory:");
  seedDefaults(db);
  setConfig(db, "swapSettleMs", 0); // no real timer waits in the post-claim/close settle poll
  tools = buildTools();
});

function tc(ctx: ChainContext) {
  return { ctx, db, mutex: createMutex() };
}

test("registry exposes the expected tool names", () => {
  const names = Object.keys(tools);
  for (const n of ["screen_pools", "list_positions", "get_wallet_balance", "get_active_bin", "get_token_info", "get_token_narrative", "get_recent_decisions", "get_config", "update_config", "get_screening_config", "update_screening_config", "deploy_position", "close_position", "claim_fees", "swap_token", "blacklist_add", "blacklist_remove", "blocklist_add", "blocklist_remove"]) {
    expect(names).toContain(n);
  }
});

test("watch_add then check_watch: volume-only pre-filter, then folded entry gate", async () => {
  const ctx = makeTestContext();
  // default trigger = minEntryVol1hUsd (5000)
  await tools.watch_add.handler(tc(ctx), { pool: "poolA", token: "Meepcat-SOL", reason: "dumping, thin" });
  const list = await tools.list_watch.handler(tc(ctx), {}) as Array<{ pool: string; trigger_vol_usd: number }>;
  expect(list).toHaveLength(1);
  expect(list[0].trigger_vol_usd).toBe(getConfig(db).minEntryVol1hUsd);

  // below trigger -> not triggered, no economics -> not deploy-ready
  const cold = await tools.check_watch.handler(tc(ctx), { pool: "poolA", triggerVolUsd: 2_000, vol24hUsd: 2_000 }) as { triggered: boolean; deployReady: boolean; entry: unknown };
  expect(cold.triggered).toBe(false); // 2,000 < default trigger 5,000
  expect(cold.entry).toBeNull();
  expect(cold.deployReady).toBe(false);

  // trigger volume recovered but economics omitted -> triggered, still not deploy-ready
  const warm = await tools.check_watch.handler(tc(ctx), { pool: "poolA", triggerVolUsd: 80_000, vol24hUsd: 80_000 }) as { triggered: boolean; deployReady: boolean };
  expect(warm.triggered).toBe(true);
  expect(warm.deployReady).toBe(false);

  // full economics, healthy yield -> deployReady
  const hot = await tools.check_watch.handler(tc(ctx), { pool: "poolA", triggerVolUsd: 80_000, vol24hUsd: 80_000, feePerDayUsd: 600, poolTvlUsd: 30_000, positionUsd: 200 }) as { triggered: boolean; deployReady: boolean; entry: { ok: boolean } };
  expect(hot.triggered).toBe(true);
  expect(hot.entry.ok).toBe(true);
  expect(hot.deployReady).toBe(true);

  // triggered but yield too low -> not deploy-ready
  const thin = await tools.check_watch.handler(tc(ctx), { pool: "poolA", triggerVolUsd: 80_000, vol24hUsd: 80_000, feePerDayUsd: 1, poolTvlUsd: 30_000, positionUsd: 200 }) as { deployReady: boolean; entry: { ok: boolean } };
  expect(thin.entry.ok).toBe(false);
  expect(thin.deployReady).toBe(false);
});

test("check_watch fetches live Meteora metrics when economics omitted", async () => {
  const fetchImpl = vi.fn(async () =>
    ({ ok: true, status: 200, json: async () => ({ data: [{ pool_address: "poolA", tvl: 30_000, volume: 80_000, fee_active_tvl_ratio: 0.02 }] }) }) as unknown as Response,
  ) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  await tools.watch_add.handler(tc(ctx), { pool: "poolA", token: "Meepcat-SOL" });

  // no vol/fee/tvl passed -> live fetch; feePerDay = 0.02 * 30k = 600 -> healthy
  const r = await tools.check_watch.handler(tc(ctx), { pool: "poolA", positionUsd: 200 }) as { source: string; triggered: boolean; deployReady: boolean; entry: { ok: boolean }; vol24hUsd: number };
  expect(r.source).toBe("live");
  expect(r.vol24hUsd).toBe(80_000);
  expect(r.triggered).toBe(true);
  expect(r.entry.ok).toBe(true);
  expect(r.deployReady).toBe(true);
  const urls = (fetchImpl as any).mock.calls.map((c: any[]) => String(c[0]));
  expect(urls.some((u: string) => u.includes("timeframe=24h"))).toBe(true);
  expect(urls.some((u: string) => u.includes("timeframe=1h"))).toBe(true);
});

test("check_watch converts positionSol to USD via the live SOL price", async () => {
  const fetchImpl = vi.fn(async (url: unknown) => {
    const u = String(url);
    if (u.includes("/pools")) {
      return { ok: true, status: 200, json: async () => ({ data: [{ pool_address: "poolA", tvl: 30_000, volume: 80_000, fee_active_tvl_ratio: 0.02 }] }) } as unknown as Response;
    }
    // Jupiter assets/search for SOL → $160
    return { ok: true, status: 200, json: async () => [{ id: SOL_MINT, usdPrice: 160 }] } as unknown as Response;
  }) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  await tools.watch_add.handler(tc(ctx), { pool: "poolA" });

  const r = await tools.check_watch.handler(tc(ctx), { pool: "poolA", positionSol: 0.5 }) as { positionUsd: number; solPriceUsd: number; deployReady: boolean; entry: { ok: boolean } };
  expect(r.solPriceUsd).toBe(160);
  expect(r.positionUsd).toBe(80); // 0.5 SOL × $160
  expect(r.entry.ok).toBe(true);
  expect(r.deployReady).toBe(true);
});

test("check_watch is fail-safe when the live fetch errors", async () => {
  const fetchImpl = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }) as unknown as Response) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  await tools.watch_add.handler(tc(ctx), { pool: "poolA" });
  const r = await tools.check_watch.handler(tc(ctx), { pool: "poolA", positionUsd: 200 }) as { triggered: boolean; deployReady: boolean; reason: string };
  expect(r.triggered).toBe(false);
  expect(r.deployReady).toBe(false);
  expect(r.reason).toContain("unavailable");
});

test("check_watch trigger uses the short window, independent of 24h economics", async () => {
  const ctx = makeTestContext();
  await tools.watch_add.handler(tc(ctx), { pool: "poolA", triggerVolUsd: 5_000 });
  // 1h volume given via manual triggerVolUsd; no 24h economics -> triggered, entry null
  const r = await tools.check_watch.handler(tc(ctx), { pool: "poolA", triggerVolUsd: 9_000 }) as { triggered: boolean; deployReady: boolean; entry: unknown; triggerTimeframe: string; curTriggerVolUsd: number };
  expect(r.triggered).toBe(true);
  expect(r.curTriggerVolUsd).toBe(9_000);
  expect(r.triggerTimeframe).toBe("1h");
  expect(r.entry).toBeNull();
  expect(r.deployReady).toBe(false);
});

test("check_watch on an unknown pool fails", async () => {
  const ctx = makeTestContext();
  const r = await tools.check_watch.handler(tc(ctx), { pool: "ghost", vol24hUsd: 1 }) as { success: boolean };
  expect(r.success).toBe(false);
});

test("update_config sets a known key and rejects unknown", async () => {
  const ctx = makeTestContext();
  await tools.update_config.handler(tc(ctx), { key: "slPct", value: -30 });
  expect(getConfig(db).slPct).toBe(-30);
  const bad = await tools.update_config.handler(tc(ctx), { key: "nope", value: 1 }) as { success: boolean };
  expect(bad.success).toBe(false);
});

test("update_screening_config sets a key, rejects bad type and unknown key", async () => {
  const ctx = makeTestContext();
  const ok = await tools.update_screening_config.handler(tc(ctx), { key: "minMcap", value: 50_000 }) as { success: boolean };
  expect(ok.success).toBe(true);
  const cfg = await tools.get_screening_config.handler(tc(ctx), {}) as { minMcap: number };
  expect(cfg.minMcap).toBe(50_000);

  const badType = await tools.update_screening_config.handler(tc(ctx), { key: "minMcap", value: "x" }) as { success: boolean };
  expect(badType.success).toBe(false);
  const badKey = await tools.update_screening_config.handler(tc(ctx), { key: "slPct", value: 1 }) as { success: boolean };
  expect(badKey.success).toBe(false);
});

test("update_screening_config handles nullable and array keys", async () => {
  const ctx = makeTestContext();
  await tools.update_screening_config.handler(tc(ctx), { key: "maxTvl", value: null });
  await tools.update_screening_config.handler(tc(ctx), { key: "blockedLaunchpads", value: ["pump.fun"] });
  const cfg = await tools.get_screening_config.handler(tc(ctx), {}) as { maxTvl: number | null; blockedLaunchpads: string[] };
  expect(cfg.maxTvl).toBeNull();
  expect(cfg.blockedLaunchpads).toEqual(["pump.fun"]);
});

test("blacklist_add adds the mint", async () => {
  const ctx = makeTestContext();
  await tools.blacklist_add.handler(tc(ctx), { mint: "MintX", reason: "rug" });
  expect(isBlacklisted(db, "MintX")).toBe(true);
});

test("deploy_position runs deploy, inserts position, logs harness decision", async () => {
  const sdk = {
    DLMM: { create: async () => ({
      lbPair: { binStep: 25, tokenXMint: { toString: () => "MintX" }, tokenYMint: { toString: () => "So111" } },
      getActiveBin: async () => ({ binId: 100, price: "1" }),
      fromPricePerLamport: (n: number) => n,
      initializePositionAndAddLiquidityByStrategy: vi.fn(async () => ({})),
    }), getAllLbPairPositionsByUser: async () => new Map() },
    StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 },
    getBinIdFromPrice: () => 0,
    getPriceOfBinByBinId: () => ({ toString: () => "0" }),
    getBinArrayKeysCoverage: () => [{}],
    getBinArrayIndexesCoverage: () => [],
    BIN_ARRAY_FEE: 0.071,
  } as any;
  const ctx2 = makeTestContext({
    dryRun: false,
    sdk,
    connection: {
      getMultipleAccountsInfo: vi.fn(async () => [{ data: [] }]),
      getBalance: async () => 100_000_000_000,
      getParsedTokenAccountsByOwner: async () => ({ value: [] }),
    } as any,
    sendTx: vi.fn(async () => "SIG"),
  });
  const res = (await tools.deploy_position.handler(tc(ctx2), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", strategy: "spot", amountSol: 1, binsBelow: 10, binsAbove: 10, mcap: 5_000_000,
  })) as { success: boolean; position?: string };
  expect(res.success).toBe(true);
  expect(res.position).toBeTruthy();
  expect(getPosition(db, res.position!)?.status).toBe("open");
  expect(recentDecisions(db, 5)[0].action).toBe("deploy_position");
  expect(recentDecisions(db, 5)[0].actor).toBe("harness");
});

test("close_position infers pool/baseMint from the DB row", async () => {
  const ctx = makeTestContext({ dryRun: true });
  const { insertPosition } = await import("../../src/db/repos/positions.js");
  insertPosition(db, { id: "pos1", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "spot", bin_lower: 90, bin_upper: 110, deploy_amount_sol: 1, deploy_params: {}, deployed_at: 0 });
  const res = (await tools.close_position.handler(tc(ctx), { positionAddress: "pos1" })) as { success: boolean; dryRun?: boolean };
  expect(res.success).toBe(true);
  expect(recentDecisions(db, 5)[0].action).toBe("close_position");
});

test("get_strategies returns the catalog and filters executableOnly", async () => {
  const ctx = makeTestContext();
  const all = (await tools.get_strategies.handler(tc(ctx), {})) as { id: string }[];
  expect(all.length).toBe(6);
  const exec = (await tools.get_strategies.handler(tc(ctx), { executableOnly: true })) as { id: string }[];
  expect(exec.map((s) => s.id).sort()).toEqual(["bid_ask_flip", "retrace_bid_ask", "spot_on_dump", "spot_wide", "tight_range_spot", "token_side"]);
});

test("update_config accepts the string sizingMode", async () => {
  const ctx = makeTestContext();
  await tools.update_config.handler(tc(ctx), { key: "sizingMode", value: "compound" });
  expect(getConfig(db).sizingMode).toBe("compound");
  await tools.update_config.handler(tc(ctx), { key: "slPct", value: -30 });
  expect(getConfig(db).slPct).toBe(-30);
});

test("get_sizing returns a suggestion from wallet balance + config", async () => {
  const ctx = makeTestContext({
    connection: { getBalance: async () => 50_000_000_000, getParsedTokenAccountsByOwner: async () => ({ value: [] }) } as any,
  });
  const out = (await tools.get_sizing.handler(tc(ctx), {})) as { stage: number; walletSol: number; perPositionSol: number };
  expect(out.walletSol).toBeCloseTo(50);
  expect(out.stage).toBe(2);
  expect(out.perPositionSol).toBe(1);
});

test("update_config rejects a non-number for a numeric key", async () => {
  const ctx = makeTestContext();
  const r = (await tools.update_config.handler(tc(ctx), { key: "slPct", value: "abc" })) as { success: boolean; error?: string };
  expect(r.success).toBe(false);
  // and the numeric key is unchanged (still the seeded default, not poisoned)
  expect(typeof getConfig(db).slPct).toBe("number");
});

test("update_config coerces a numeric string into a number for a numeric key", async () => {
  const ctx = makeTestContext();
  const r = (await tools.update_config.handler(tc(ctx), { key: "trailingDropPct", value: "5" })) as { success: boolean; value?: unknown };
  expect(r.success).toBe(true);
  expect(r.value).toBe(5);
  // stored as a real number, never the string "5" (anti-poison)
  expect(getConfig(db).trailingDropPct).toBe(5);
  expect(typeof getConfig(db).trailingDropPct).toBe("number");
});

test("update_config coerces a negative numeric string", async () => {
  const ctx = makeTestContext();
  await tools.update_config.handler(tc(ctx), { key: "slPct", value: "-30" });
  expect(getConfig(db).slPct).toBe(-30);
});

test("update_config rejects an invalid sizingMode value", async () => {
  const ctx = makeTestContext();
  const r = (await tools.update_config.handler(tc(ctx), { key: "sizingMode", value: "aggressive" })) as { success: boolean };
  expect(r.success).toBe(false);
  expect(getConfig(db).sizingMode).toBe("flat"); // unchanged
});

test("update_config rejects a non-numeric depositCacheTtlSec (anti-poison)", async () => {
  const ctx = makeTestContext();
  const r = (await tools.update_config.handler(tc(ctx), { key: "depositCacheTtlSec", value: "abc" })) as { success: boolean };
  expect(r.success).toBe(false);
});

test("update_config rejects a non-numeric trailingMinExitPct (anti-poison)", async () => {
  const ctx = makeTestContext();
  const r = await tools.update_config.handler(tc(ctx), { key: "trailingMinExitPct", value: "abc" });
  expect((r as { success: boolean }).success).toBe(false);
});

test("update_config rejects a non-numeric minSwapSol (anti-poison)", async () => {
  const ctx = makeTestContext();
  const r = await tools.update_config.handler(tc(ctx), { key: "minSwapSol", value: "abc" });
  expect((r as { success: boolean }).success).toBe(false);
});

test("deploy_position refuses an oversized deploy (sizing guard), no chain call", async () => {
  const created = vi.fn();
  const ctx = makeTestContext({
    dryRun: false,
    connection: { getBalance: async () => 1_000_000_000, getParsedTokenAccountsByOwner: async () => ({ value: [] }) } as any,
    sdk: { DLMM: { create: created, getAllLbPairPositionsByUser: async () => new Map() } } as any,
  });
  const res = (await tools.deploy_position.handler(tc(ctx), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", strategy: "spot", amountSol: 50, binsBelow: 10, binsAbove: 10, mcap: 500000,
  })) as { success: boolean; error?: string };
  expect(res.success).toBe(false);
  expect(res.error).toBeTruthy();
  expect(created).not.toHaveBeenCalled();
  expect(recentDecisions(db, 5)[0].action).toBe("deploy_position");
});

test("deploy_position resolves rangePct to bins via computeBinRange", async () => {
  const initSpy = vi.fn(async () => ({}));
  const sdk = {
    DLMM: { create: async () => ({
      lbPair: { binStep: 100, tokenXMint: { toString: () => "MintX" }, tokenYMint: { toString: () => "So111" } },
      getActiveBin: async () => ({ binId: 1000, price: "1" }),
      fromPricePerLamport: (n: number) => n,
      initializePositionAndAddLiquidityByStrategy: initSpy,
      addLiquidityByStrategyChunkable: vi.fn(async () => [{}]),
      createExtendedEmptyPosition: vi.fn(async () => [{}]),
    }), getAllLbPairPositionsByUser: async () => new Map() },
    StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 },
    getBinIdFromPrice: (price: number) => Math.round(price * 1000),
    getPriceOfBinByBinId: () => ({ toString: () => "0" }),
    getBinArrayKeysCoverage: () => [{}],
    getBinArrayIndexesCoverage: () => [],
    BIN_ARRAY_FEE: 0.071,
  } as any;
  const ctx = makeTestContext({
    dryRun: true, sdk,
    connection: { getBalance: async () => 1000_000_000_000, getParsedTokenAccountsByOwner: async () => ({ value: [] }), getMultipleAccountsInfo: async () => [{ data: [] }] } as any,
  });
  const res = (await tools.deploy_position.handler(tc(ctx), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", strategy: "spot", amountSol: 1, binsBelow: 5, binsAbove: 5,
    mcap: 5_000_000, rangePctLower: -10, rangePctUpper: 10,
  })) as { success: boolean; dryRun?: boolean; lowerBinId?: number; upperBinId?: number };
  expect(res.lowerBinId).toBe(900);
  expect(res.upperBinId).toBe(1100);
});

test("deploy_position rejects an inverted rangePct without touching the chain", async () => {
  const created = vi.fn();
  const ctx = makeTestContext({
    dryRun: false,
    connection: { getBalance: async () => 100_000_000_000, getParsedTokenAccountsByOwner: async () => ({ value: [] }) } as any,
    sdk: { DLMM: { create: created, getAllLbPairPositionsByUser: async () => new Map() } } as any,
  });
  const res = (await tools.deploy_position.handler(tc(ctx), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", strategy: "spot", amountSol: 1, binsBelow: 5, binsAbove: 5,
    mcap: 5_000_000, rangePctLower: 10, rangePctUpper: -10,
  })) as { success: boolean; error?: string };
  expect(res.success).toBe(false);
  expect(created).not.toHaveBeenCalled();
});

test("deploy_token_side dry-run logs a decision but inserts nothing", async () => {
  const sdk = {
    DLMM: { create: async () => ({
      lbPair: { binStep: 100, tokenXMint: { toString: () => "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" }, tokenYMint: { toString: () => "So111" } },
      getActiveBin: async () => ({ binId: 1000, price: "1" }),
      fromPricePerLamport: (n: number) => n,
      initializePositionAndAddLiquidityByStrategy: vi.fn(async () => ({})),
      addLiquidityByStrategyChunkable: vi.fn(async () => [{}]),
      createExtendedEmptyPosition: vi.fn(async () => [{}]),
    }), getAllLbPairPositionsByUser: async () => new Map() },
    StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 },
    getBinIdFromPrice: (price: number) => Math.round(price * 1000),
    getPriceOfBinByBinId: () => ({ toString: () => "0" }),
    getBinArrayKeysCoverage: () => [{}],
    getBinArrayIndexesCoverage: () => [],
    BIN_ARRAY_FEE: 0.071,
  } as any;
  const ctx = makeTestContext({
    dryRun: true, sdk,
    connection: {
      getMultipleAccountsInfo: async () => [{ data: [] }],
      getParsedAccountInfo: async () => ({ value: { data: { parsed: { info: { decimals: 6 } } } } }),
    } as any,
  });
  const res = (await tools.deploy_token_side.handler(tc(ctx), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", amountBase: 1000, costSol: 2, binsAbove: 25,
  })) as { success: boolean; dryRun?: boolean };
  expect(res.dryRun).toBe(true);
  // nothing inserted (no open positions)
  const { listOpenPositions } = await import("../../src/db/repos/positions.js");
  expect(listOpenPositions(db)).toHaveLength(0);
  expect(recentDecisions(db, 5)[0].action).toBe("deploy_token_side");
});

test("deploy_token_side deploys token-only (amountSol 0) and records a token position", async () => {
  const initSpy = vi.fn(async () => ({}));
  const sdk = {
    DLMM: { create: async () => ({
      lbPair: { binStep: 100, tokenXMint: { toString: () => "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" }, tokenYMint: { toString: () => "So111" } },
      getActiveBin: async () => ({ binId: 1000, price: "1" }),
      fromPricePerLamport: (n: number) => n,
      initializePositionAndAddLiquidityByStrategy: initSpy,
      addLiquidityByStrategyChunkable: vi.fn(async () => [{}]),
      createExtendedEmptyPosition: vi.fn(async () => [{}]),
    }), getAllLbPairPositionsByUser: async () => new Map() },
    StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 },
    getBinIdFromPrice: (price: number) => Math.round(price * 1000),
    getPriceOfBinByBinId: () => ({ toString: () => "0" }),
    getBinArrayKeysCoverage: () => [{}],
    getBinArrayIndexesCoverage: () => [],
    BIN_ARRAY_FEE: 0.071,
  } as any;
  const ctx = makeTestContext({
    dryRun: false, sdk,
    connection: { getParsedAccountInfo: async () => ({ value: { data: { parsed: { info: { decimals: 6 } } } } }), getMultipleAccountsInfo: async () => [{ data: [] }] } as any,
    sendTx: vi.fn(async () => "SIG"),
  });
  const res = (await tools.deploy_token_side.handler(tc(ctx), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", amountBase: 1000, costSol: 2, binsAbove: 25,
  })) as { success: boolean; position?: string };
  expect(res.success).toBe(true);
  const params = (initSpy.mock.calls[0] as unknown as unknown[])[0] as { totalYAmount: { toString(): string } };
  expect(params.totalYAmount.toString()).toBe("0");
  expect(getPosition(db, res.position!)?.deploy_amount_sol).toBe(2);
  expect(getPosition(db, res.position!)?.base_mint).toBe("MintX");
  expect(recentDecisions(db, 5)[0].action).toBe("deploy_token_side");
});

test("claim_fees records the pre-claim unclaimed delta into claimed_fees_sol (live)", async () => {
  const { insertPosition } = await import("../../src/db/repos/positions.js");
  // Use valid base58 addresses so PublicKey() calls in chain helpers don't throw.
  const POOL = "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC";
  const POS  = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
  insertPosition(db, { id: POS, pool: POOL, base_mint: "MintX", quote_mint: "So111", strategy: "spot", bin_lower: 0, bin_upper: 10, deploy_amount_sol: 1, deploy_params: {}, deployed_at: 0 });

  const positionData = {
    totalXAmount: { toString: () => String(10 * 1e9) },  // baseAmount 10 (decX 9)
    totalYAmount: { toString: () => String(1 * 1e9) },   // quoteAmount 1
    feeX: { toString: () => String(2 * 1e9) },           // unclaimedFeeBase 2
    feeY: { toString: () => String(0.1 * 1e9) },         // unclaimedFeeQuote 0.1
    lowerBinId: 0, upperBinId: 10,
  };
  const info = {
    tokenX: { mint: { decimals: 9, address: { toString: () => "MintX" } } },
    tokenY: { mint: { decimals: 9 } },
    lbPair: { activeId: 5 },
    lbPairPositionsData: [{ publicKey: { toString: () => POS }, positionData }],
  };
  const poolMock = {
    getActiveBin: async () => ({ binId: 5, price: { toString: () => "0.1" } }),
    fromPricePerLamport: (n: number) => n,
    getPosition: async () => ({}),
    claimSwapFee: async () => ["tx1"],
  };
  const sdk = {
    DLMM: {
      create: async () => poolMock,
      getAllLbPairPositionsByUser: async () => new Map([[POOL, info]]),
    },
  } as any;
  const ctx = makeTestContext({ dryRun: false, sdk, connection: {
    getBalance: async () => 0,
    getParsedTokenAccountsByOwner: async () => ({ value: [] }),
  } as any, sendTx: vi.fn(async () => "SIG") });

  await tools.claim_fees.handler(tc(ctx), { positionAddress: POS, poolAddress: POOL });

  // priceInSol = 0.1; unclaimedFeeSol = 0.1 + 2 * ((2 - 1)/10... ) -> 0.1 + 2*0.1 = 0.3
  expect(getPosition(db, POS)!.claimed_fees_sol).toBeCloseTo(0.3, 6);
});

test("claim_fees records nothing in pure dry-run", async () => {
  const { insertPosition } = await import("../../src/db/repos/positions.js");
  insertPosition(db, { id: "pos2", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "spot", bin_lower: 0, bin_upper: 10, deploy_amount_sol: 1, deploy_params: {}, deployed_at: 0 });
  const ctx = makeTestContext({ dryRun: true });
  await tools.claim_fees.handler(tc(ctx), { positionAddress: "pos2", poolAddress: "PoolA" });
  expect(getPosition(db, "pos2")!.claimed_fees_sol).toBe(0);
});

test("deploy_flip deploys a SOL bid-leg tagged managed", async () => {
  const initSpy = vi.fn(async () => ({}));
  const sdk = {
    DLMM: { create: async () => ({
      lbPair: { binStep: 100, tokenXMint: { toString: () => "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" }, tokenYMint: { toString: () => "So111" } },
      getActiveBin: async () => ({ binId: 1000, price: "1" }),
      fromPricePerLamport: (n: number) => n,
      initializePositionAndAddLiquidityByStrategy: initSpy,
      addLiquidityByStrategyChunkable: vi.fn(async () => [{}]),
      createExtendedEmptyPosition: vi.fn(async () => [{}]),
    }), getAllLbPairPositionsByUser: async () => new Map() },
    StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 },
    getBinIdFromPrice: (price: number) => Math.round(price * 1000),
    getPriceOfBinByBinId: () => ({ toString: () => "0" }),
    getBinArrayKeysCoverage: () => [{}],
    getBinArrayIndexesCoverage: () => [],
    BIN_ARRAY_FEE: 0.071,
  } as any;
  const ctx = makeTestContext({
    dryRun: false, sdk,
    connection: { getBalance: async () => 100_000_000_000, getParsedTokenAccountsByOwner: async () => ({ value: [] }), getMultipleAccountsInfo: async () => [{ data: [] }] } as any,
    sendTx: vi.fn(async () => "SIG"),
  });
  const res = (await tools.deploy_flip.handler(tc(ctx), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", amountSol: 1, mcap: 5_000_000, binsBelow: 20,
  })) as { success: boolean; position?: string };
  expect(res.success).toBe(true);
  const np = getPosition(db, res.position!);
  expect(np?.strategy).toBe("bid_ask_flip");
  expect(JSON.parse(np!.deploy_params)).toMatchObject({ managed: "bid_ask_flip", leg: "sol", flipCount: 0, span: 20 });
  expect(recentDecisions(db, 5)[0].action).toBe("deploy_flip");
});

test("update_config rejects a non-numeric minEntryVol1hUsd (anti-poison)", async () => {
  const ctx = makeTestContext();
  const r = await tools.update_config.handler(tc(ctx), { key: "minEntryVol1hUsd", value: "abc" });
  expect((r as { success: boolean }).success).toBe(false);
});

test("claim_fees passes baseMint, skipSwap, and minSwapSol to claimFees", async () => {
  const { insertPosition } = await import("../../src/db/repos/positions.js");
  insertPosition(db, { id: "pos1", pool: "PoolA", base_mint: "MintX", quote_mint: "So111", strategy: "spot", bin_lower: 0, bin_upper: 10, deploy_amount_sol: 1, deploy_params: {}, deployed_at: 0 });
  const spy = vi.spyOn(claimMod, "claimFees").mockResolvedValue({ success: true, claimed: false } as any);
  const ctx = makeTestContext({ dryRun: true });
  await tools.claim_fees.handler(tc(ctx), { positionAddress: "pos1", poolAddress: "PoolA", skipSwap: true });
  expect(spy).toHaveBeenCalledTimes(1);
  const arg = spy.mock.calls[0][1];
  expect(arg.baseMint).toBe("MintX");
  expect(arg.skipSwap).toBe(true);
  expect(arg.minSwapSol).toBe(getConfig(db).minSwapSol);
  spy.mockRestore();
});
