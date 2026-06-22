import { spawn } from "child_process";
import { existsSync } from "node:fs";

export interface GmgnTokenData {
  mcap: number;
  liquidity: number;
  holders: number;
  smartMoney: number;
  kol: number;
  rugRisk: number; // 0-1, higher = riskier
  devHolderPct: number;
  topHolderPct: number;
  renounced: boolean;
  twitter?: string;
  website?: string;
  price?: number;
  priceChange24h?: number;
}

const EMPTY_GMGN: GmgnTokenData = {
  mcap: 0,
  liquidity: 0,
  holders: 0,
  smartMoney: 0,
  kol: 0,
  rugRisk: 1, // max risk when unknown
  devHolderPct: 0,
  topHolderPct: 0,
  renounced: false,
};

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Resolve the gmgn-cli entry point. Reads GMGN_CLI_PATH from env (set by env.ts
 * from process.env). Returns null when unset → GMGN enrichment is disabled and
 * every pool gets EMPTY_GMGN. This replaces a hardcoded `/home/ubuntu/...`
 * Linux path that silently spawned a non-existent file on any other host
 * (macOS dev, different VPS), making discovery enrichment silently empty with
 * no warning. Now: unset = off (logged once); set-but-missing = off (warned once).
 */
export interface GmgnEnv {
  GMGN_CLI_PATH?: string;
}

let _resolvedPath: string | null | undefined;
let _warnedMissing = false;
let _warnedDisabled = false;

/** Test hook: reset the memoized resolution + warning flags. */
export function _resetGmgnResolver(): void {
  _resolvedPath = undefined;
  _warnedMissing = false;
  _warnedDisabled = false;
}

/** Test hook: inject a resolved path without going through env. */
export function _setGmgnPath(path: string | null): void {
  _resolvedPath = path;
}

function resolveGmgnPath(env: GmgnEnv): string | null {
  if (_resolvedPath !== undefined) return _resolvedPath;
  const p = env.GMGN_CLI_PATH?.trim();
  if (!p) {
    if (!_warnedDisabled) {
      _warnedDisabled = true;
      console.warn("[gmgn] GMGN_CLI_PATH not set — token enrichment disabled (pools get empty GMGN data).");
    }
    _resolvedPath = null;
    return null;
  }
  if (!existsSync(p)) {
    if (!_warnedMissing) {
      _warnedMissing = true;
      console.warn(`[gmgn] GMGN_CLI_PATH="${p}" does not exist — token enrichment disabled.`);
    }
    _resolvedPath = null;
    return null;
  }
  _resolvedPath = p;
  return p;
}

/**
 * Spawn gmgn-cli and parse JSON output. Returns null on failure or when GMGN is
 * disabled (path unset/missing). `env` is injectable for tests.
 */
async function execGmgnCli(args: string[], env: GmgnEnv = process.env): Promise<unknown | null> {
  const cli = resolveGmgnPath(env);
  if (!cli) return null;
  return new Promise((resolve) => {
    const child = spawn("node", [cli, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });

    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("close", (code) => {
      if (code !== 0 || !stdout.trim()) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(null);
      }
    });

    child.on("error", () => {
      resolve(null);
    });

    // Timeout 10s
    setTimeout(() => {
      child.kill();
      resolve(null);
    }, 10000);
  });
}

/**
 * Fetch token data from GMGN CLI. Used for pool enrichment during discovery.
 * Returns null when GMGN is disabled or the fetch fails — caller should use
 * safe defaults.
 */
export async function getGmgnTokenData(mint: string, env: GmgnEnv = process.env): Promise<GmgnTokenData | null> {
  const raw = (await execGmgnCli([
    "token",
    "info",
    "--chain",
    "sol",
    "--address",
    mint,
    "--raw",
  ], env)) as GmgnRawData | null;

  if (!raw || !raw.address) return null;
  return normalizeGmgn(raw);
}

/**
 * Batch fetch GMGN data for multiple mints. Returns map of mint -> GmgnTokenData.
 * Missing/failed entries are omitted from the map. When GMGN is disabled (path
 * unset/missing), returns an empty map immediately without spawning. Concurrent
 * limited to avoid overload. `env` is injectable for tests.
 */
export async function batchGmgnTokenData(mints: string[], env: GmgnEnv = process.env): Promise<Map<string, GmgnTokenData>> {
  const results = new Map<string, GmgnTokenData>();
  // Fast path: if GMGN is disabled, skip spawning entirely.
  if (resolveGmgnPath(env) === null) return results;
  const BATCH_SIZE = 5;

  for (let i = 0; i < mints.length; i += BATCH_SIZE) {
    const batch = mints.slice(i, i + BATCH_SIZE);
    const pending = batch.map(async (mint) => {
      const data = await getGmgnTokenData(mint, env);
      if (data) results.set(mint, data);
    });
    await Promise.allSettled(pending);
  }

  return results;
}

interface GmgnRawData {
  address?: string;
  symbol?: string;
  name?: string;
  migration_market_cap?: number;
  liquidity?: string;
  holder_count?: number;
  dev?: {
    top_10_holder_rate?: string;
    creator_token_status?: string;
  };
  stat?: {
    holder_count?: number;
  };
  link?: {
    twitter_username?: string;
    website?: string;
  };
  wallet_tags_stat?: {
    smart_wallets?: number;
    renowned_wallets?: number;
  };
  price?: {
    price?: string;
    price_24h?: string;
  };
}

/** Normalize raw gmgn-cli JSON into the GmgnTokenData shape. Exported for tests. */
export function normalizeGmgn(raw: GmgnRawData): GmgnTokenData {
  const priceData = raw.price ?? {};
  const stat = raw.stat ?? {};
  const dev = raw.dev ?? {};
  const walletTags = raw.wallet_tags_stat ?? {};
  const link = raw.link ?? {};

  // Rug risk heuristic based on available flags
  // cto_flag (not in CLI output), creator_status, concentration
  let rugRisk = 0.5; // default medium
  if (dev.creator_token_status === "creator_close") rugRisk -= 0.2; // renounced = safer
  const top10 = num(dev.top_10_holder_rate);
  if (top10 > 0.5) rugRisk += 0.3; // concentrated = riskier
  rugRisk = Math.max(0, Math.min(1, rugRisk));

  return {
    mcap: num(raw.migration_market_cap),
    liquidity: num(raw.liquidity),
    holders: num(stat.holder_count ?? raw.holder_count),
    smartMoney: num(walletTags.smart_wallets),
    kol: num(walletTags.renowned_wallets),
    rugRisk,
    devHolderPct: num(dev.top_10_holder_rate),
    topHolderPct: num(dev.top_10_holder_rate),
    renounced: dev.creator_token_status === "creator_close",
    twitter: link.twitter_username ?? undefined,
    website: link.website ?? undefined,
    price: num(priceData.price),
    priceChange24h: priceData.price_24h && priceData.price
      ? ((num(priceData.price) - num(priceData.price_24h)) / num(priceData.price_24h)) * 100
      : undefined,
  };
}

/**
 * Get GMGN data with safe fallback. Returns empty data on failure.
 */
export async function getGmgnTokenDataSafe(mint: string, env: GmgnEnv = process.env): Promise<GmgnTokenData> {
  const data = await getGmgnTokenData(mint, env);
  return data ?? { ...EMPTY_GMGN };
}
