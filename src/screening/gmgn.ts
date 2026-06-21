import { spawn } from "child_process";

const GMGN_CLI = "/home/ubuntu/.npm-global/lib/node_modules/gmgn-cli/dist/index.js";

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
 * Spawn gmgn-cli and parse JSON output. Returns null on failure.
 */
async function execGmgnCli(args: string[]): Promise<unknown | null> {
  return new Promise((resolve) => {
    const child = spawn("node", [GMGN_CLI, ...args], {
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
 * Returns null on fetch failure — caller should use safe defaults.
 */
export async function getGmgnTokenData(mint: string): Promise<GmgnTokenData | null> {
  const raw = (await execGmgnCli([
    "token",
    "info",
    "--chain",
    "sol",
    "--address",
    mint,
    "--raw",
  ])) as GmgnRawData | null;

  if (!raw || !raw.address) return null;
  return normalizeGmgn(raw);
}

/**
 * Batch fetch GMGN data for multiple mints. Returns map of mint -> GmgnTokenData.
 * Missing/failed entries are omitted from the map. Concurrent limited to avoid overload.
 */
export async function batchGmgnTokenData(mints: string[]): Promise<Map<string, GmgnTokenData>> {
  const results = new Map<string, GmgnTokenData>();
  const BATCH_SIZE = 5;

  for (let i = 0; i < mints.length; i += BATCH_SIZE) {
    const batch = mints.slice(i, i + BATCH_SIZE);
    const pending = batch.map(async (mint) => {
      const data = await getGmgnTokenData(mint);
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

function normalizeGmgn(raw: GmgnRawData): GmgnTokenData {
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
export async function getGmgnTokenDataSafe(mint: string): Promise<GmgnTokenData> {
  const data = await getGmgnTokenData(mint);
  return data ?? { ...EMPTY_GMGN };
}
