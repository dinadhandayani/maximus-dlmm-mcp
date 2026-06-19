import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { listOpenPositions } from "../db/repos/positions.js";
import { activeCooldownPools } from "../db/repos/cooldowns.js";
import { isBlacklisted, isBlocklisted } from "../db/repos/lists.js";
import { listWatch } from "../db/repos/watchlist.js";
import { discoverPools } from "./discovery.js";
import { rejectReason } from "./filters.js";
import { scoreCandidate } from "./scoring.js";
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
 * apply hard filters, score survivors, and return the top `limit` ranked candidates.
 * This is what the MCP `screen_pools` tool calls.
 */
export async function screenPools(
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
    cooldownPools: new Set(activeCooldownPools(db, now)),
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
    candidates.push({ ...p, score: scoreCandidate(p) });
  }
  candidates.sort((a, b) => b.score - a.score);
  return { candidates: candidates.slice(0, limit), screened: pools.length, rejected };
}
