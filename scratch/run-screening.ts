import Database from "better-sqlite3";
import { discoverPools } from "../src/screening/discovery.js";
import { rejectReason } from "../src/screening/filters.js";
import { evaluateTokenSecurity, evaluateSmartMoney } from "../src/screening/gmgn.js";
import { DEFAULT_SCREENING_CONFIG } from "../src/screening/types.js";

async function run() {
  const db = new Database('maximus.db');
  
  const customConfig = {
    ...DEFAULT_SCREENING_CONFIG,
    minMcap: 250_000,
    minHolders: 500,
    minVolume: 2000,
    minActiveTvl: 5000,
    minFeeActiveTvlRatio: 0.003, // 0.3%
    timeframe: "30m", // User requested 30m, we'll see if API handles it
  };

  const mockCtx = {
    fetchImpl: fetch,
    dryRun: true,
    paper: true,
  } as any;

  console.log("Fetching eligible pools with custom config...");
  const rawPools = await discoverPools(mockCtx, customConfig as any);
  
  const rejectionCounts: Record<string, number> = {};
  const candidates = [];

  for (const p of rawPools) {
    const reason = rejectReason(p, customConfig as any, { 
      now: Date.now(), 
      occupiedPools: new Set(), occupiedMints: new Set(), cooldownMints: new Set(), watchlistPools: new Set(), 
      isBlacklisted: () => false, isBlocklisted: () => false 
    });
    if (reason) {
      rejectionCounts[reason] = (rejectionCounts[reason] || 0) + 1;
    } else {
      candidates.push(p);
    }
  }

  console.log(`Found ${candidates.length} pools out of ${rawPools.length} screened. Rejected: ${rawPools.length - candidates.length}`);
  console.log("Rejection Reasons Breakdown:");
  for (const [r, count] of Object.entries(rejectionCounts)) {
    console.log(`- ${r}: ${count}`);
  }

  for (const pool of candidates.slice(0, 5)) {
    console.log(`\n-----------------------------------------`);
    console.log(`Token: ${pool.baseSymbol} (${pool.baseMint})`);
    console.log(`Pool: ${pool.poolAddress}`);
    console.log(`Vol 30m: $${pool.volume.toFixed(2)}, TVL: $${pool.tvl.toFixed(2)}, MCAP: $${pool.mcap.toFixed(2)}`);
    console.log(`Fee/TVL: ${(pool.feeActiveTvlRatio * 100).toFixed(2)}%, Holders: ${pool.holders}`);
    
    console.log("\n[1] Security Gate:");
    const sec = await evaluateTokenSecurity(pool.baseMint);
    console.log(`    Is Safe: ${sec.isSafe}`);
    if (!sec.isSafe) console.log(`    Reasons: ${sec.reasons.join(" | ")}`);

    console.log("\n[2] Smart Money Gate:");
    const sm = await evaluateSmartMoney(pool.baseMint);
    console.log(`    Active SM: ${sm.activeCount}, Exit Rate: ${(sm.exitRate * 100).toFixed(1)}%`);
    console.log(`    Advisory Tier: ${sm.advisoryTiers}`);
    if (sm.reasons.length > 0) console.log(`    Reasons: ${sm.reasons.join(" | ")}`);
  }
}

run().catch(console.error);
