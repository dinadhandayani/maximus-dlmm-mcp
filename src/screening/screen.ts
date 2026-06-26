import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { listOpenPositions } from "../db/repos/positions.js";
import { activeCooldownMints } from "../db/repos/cooldowns.js";
import { isBlacklisted, isBlocklisted } from "../db/repos/lists.js";
import { listWatch } from "../db/repos/watchlist.js";
import { discoverPools } from "./discovery.js";
import { rejectReason } from "./filters.js";
import { enrichPvpRisk } from "./pvp.js";
import {
  DEFAULT_SCREENING_CONFIG,
  type Candidate,
  type Exclusions,
  type ScreeningConfig,
} from "./types.js";

export interface ScreenOptions {
  config?: Partial<ScreeningConfig>;
  limit?: number;
  now?: number;
}

export interface ScreenResult {
  candidates: Candidate[];
  screened: number;
  rejected: number;
}

/**
 * Discover pools, exclude anything we hold / on cooldown / blacklisted / blocklisted,
 * apply hard filters, and return the top `limit` candidates sorted by volume.
 * This is what the MCP `fetch_eligible_pools` tool calls.
 */
export async function fetchEligiblePools(
  ctx: ChainContext,
  db: Database,
  opts: ScreenOptions = {},
): Promise<ScreenResult> {
  const cfg: ScreeningConfig = { ...DEFAULT_SCREENING_CONFIG, ...opts.config };
  const now = opts.now ?? Date.now();
  const limit = opts.limit ?? 10;

  const pools = await discoverPools(ctx, cfg);

  const open = listOpenPositions(db);
  const ex: Exclusions = {
    now,
    occupiedPools: new Set(open.map((p) => p.pool)),
    occupiedMints: new Set(open.map((p) => p.base_mint)),
    cooldownMints: new Set(activeCooldownMints(db, now)),
    watchlistPools: new Set(listWatch(db).map((w) => w.pool)),
    isBlacklisted: (m) => isBlacklisted(db, m),
    isBlocklisted: (d) => isBlocklisted(db, d),
  };

  const candidates: Candidate[] = [];
  let rejected = 0;
  for (const p of pools) {
    if (rejectReason(p, cfg, ex) !== null) {
      rejected += 1;
      continue;
    }
    candidates.push({ ...p });
  }
  candidates.sort((a, b) => b.volume - a.volume);
  const finalists = candidates.slice(0, limit);

  // Enrich PVP Risk on finalists
  const pvpInput = finalists.map((c) => ({
    poolAddress: c.poolAddress,
    baseSymbol: c.baseSymbol,
    baseMint: c.baseMint,
    score: c.volume, // volume as proxy for score
  }));
  const pvpMap = await enrichPvpRisk(ctx, pvpInput, limit);

  for (const c of finalists) {
    const risk = pvpMap.get(c.poolAddress);
    if (risk) {
      c.pvpRisk = risk.risk;
      if (risk.rival) c.pvpRivalMint = risk.rival.mint;
    } else {
      c.pvpRisk = "none";
    }
  }

  return { candidates: finalists, screened: pools.length, rejected };
}
