# Maximus Screening Layer (Plan 5)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `screening/` — pool discovery via the Meteora Pool Discovery API, hard filters (including cooldown / blacklist / blocklist / occupied-pool exclusion from our DB), the scoring formula, the `screenPools` orchestrator that the MCP `screen_pools` tool will call, token research (Jupiter), and the per-pool `feePerTvl24h` fetch the guardian's LOW_YIELD rule needs.

**Architecture:** Discovery normalizes raw Meteora JSON into a flat `ScreenPool` value so filters/scoring stay clean and pure. Filters and scoring are pure functions (exhaustively unit-testable). `screenPools(ctx, db, opts)` orchestrates: discover → build exclusion sets from the DB (open positions, cooldowns, blacklist, blocklist) → reject via the pure filter → score survivors → rank → top N. HTTP uses the injectable `ctx.fetchImpl` (no network in tests). Screening thresholds live in a `ScreeningConfig` with defaults (ported from meridian); DB-backed overrides are wired later in the MCP plan.

**Tech Stack:** TypeScript, Node ESM, `vitest`. Builds on Plans 1–4 (uses `ChainContext` for fetch, the DB repos for exclusions).

This is Plan 5 of 7. Ships independently testable software: discovery + filters + scoring + orchestrator + token research + fee metrics, all unit-tested against injected fakes.

---

## Background: source references (meridian `tools/screening.js`, `token.js`)

- **Discovery:** `GET https://pool-discovery-api.datapi.meteora.ag/pools?page_size=50&timeframe=5m&category=trending` → `{ data: [ pool ] }`. Per-pool fields we read: `pool_address`/`address`, `name`, `tvl`/`active_tvl`, `volume`, `fee_active_tvl_ratio`, `volatility`, `dlmm_params.bin_step`, `base_token_holders`, `pool_type`, `base_token_has_critical_warnings`, `base_token_has_high_supply_concentration`, `base_token_has_high_single_ownership`, `quote_token_has_critical_warnings`, `token_x.{address,symbol,market_cap,organic_score,launchpad,dev,created_at}`, `token_y.organic_score`.
- **Scoring (verbatim):** `feeActiveTvlRatio*1000 + organicScore*10 + volume/100 + holders/100`. Unbounded, higher = better.
- **Hard filters (order):** safety flags → mcap range → holders → volume → TVL range → bin_step range → fee/active-TVL ratio → volatility usable (`isFinite && >0`) → base organic → quote organic → blocked launchpad → token age min/max → occupied pool → occupied mint → cooldown → blacklist(mint) → blocklist(dev).
- **`feePerTvl24h`:** the pool's `fee_active_tvl_ratio` at `timeframe=24h` (a fraction, 0.05 = 5%). Matches the rule engine's `lowYieldThreshold` (0.05) scale.
- **Token research:** Jupiter datapi `https://datapi.jup.ag/v1`. `getTokenInfo`: `GET /assets/search?query={q}` → tokens with `id,name,symbol,mcap,usdPrice,liquidity,holderCount,organicScore,organicScoreLabel,launchpad,audit.{botHoldersPercentage,topHoldersPercentage,mintAuthorityDisabled,freezeAuthorityDisabled}`. `getTokenNarrative`: `GET /chaininsight/narrative/{mint}` → `{ narrative, status }`.
- **Config defaults:** minFeeActiveTvlRatio 0.05, minTvl 10_000, maxTvl 150_000, minVolume 500, minOrganic 60, minQuoteOrganic 60, minHolders 500, minMcap 150_000, maxMcap 10_000_000, minBinStep 80, maxBinStep 125, timeframe "5m", category "trending", pageSize 50.

Deferred vs meridian (note, don't build): Discord signals, PVP detection, indicator confirmation, smart-wallet holder PnL, GMGN fee refinement.

---

## File Structure

- `src/screening/types.ts` — `ScreenPool`, `Candidate`, `ScreeningConfig`, `DEFAULT_SCREENING_CONFIG`, `Exclusions`.
- `src/screening/scoring.ts` — `scoreCandidate` (pure).
- `src/screening/filters.ts` — `rejectReason` (pure).
- `src/screening/discovery.ts` — `discoverPools` (fetch + normalize).
- `src/screening/screen.ts` — `screenPools` (orchestrator).
- `src/screening/token.ts` — `getTokenInfo`, `getTokenNarrative`.
- `src/screening/feeMetrics.ts` — `getPoolFeePerTvl24h`.
- `test/screening/*.test.ts`.

---

## Task 1: Screening types + config

**Files:** Create `src/screening/types.ts`; Test `test/screening/types.test.ts`.

- [ ] **Step 1: Write failing test `test/screening/types.test.ts`**

```typescript
import { expect, test } from "vitest";
import { DEFAULT_SCREENING_CONFIG } from "../../src/screening/types.js";

test("DEFAULT_SCREENING_CONFIG has the ported defaults", () => {
  expect(DEFAULT_SCREENING_CONFIG.minTvl).toBe(10_000);
  expect(DEFAULT_SCREENING_CONFIG.maxTvl).toBe(150_000);
  expect(DEFAULT_SCREENING_CONFIG.minFeeActiveTvlRatio).toBe(0.05);
  expect(DEFAULT_SCREENING_CONFIG.minOrganic).toBe(60);
  expect(DEFAULT_SCREENING_CONFIG.minBinStep).toBe(80);
  expect(DEFAULT_SCREENING_CONFIG.maxBinStep).toBe(125);
  expect(DEFAULT_SCREENING_CONFIG.timeframe).toBe("5m");
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/screening/types.test.ts`

- [ ] **Step 3: Implement `src/screening/types.ts`**

```typescript
/** A pool normalized from the Meteora Pool Discovery API into a flat value. */
export interface ScreenPool {
  poolAddress: string;
  name: string;
  tvl: number;
  volume: number;
  feeActiveTvlRatio: number;
  volatility: number;
  binStep: number;
  baseMint: string;
  baseSymbol: string;
  baseOrganic: number;
  quoteOrganic: number;
  mcap: number;
  holders: number;
  launchpad: string | null;
  dev: string | null;
  createdAt: number | null; // unix ms
  hasCriticalWarnings: boolean;
  hasHighSupplyConcentration: boolean;
  hasHighSingleOwnership: boolean;
  quoteHasCriticalWarnings: boolean;
  poolType: string | null;
}

export interface Candidate extends ScreenPool {
  score: number;
}

export interface ScreeningConfig {
  minFeeActiveTvlRatio: number;
  minTvl: number;
  maxTvl: number | null;
  minVolume: number;
  minOrganic: number;
  minQuoteOrganic: number;
  minHolders: number;
  minMcap: number;
  maxMcap: number;
  minBinStep: number;
  maxBinStep: number;
  blockedLaunchpads: string[];
  minTokenAgeHours: number | null;
  maxTokenAgeHours: number | null;
  timeframe: string;
  category: string;
  pageSize: number;
}

export const DEFAULT_SCREENING_CONFIG: ScreeningConfig = {
  minFeeActiveTvlRatio: 0.05,
  minTvl: 10_000,
  maxTvl: 150_000,
  minVolume: 500,
  minOrganic: 60,
  minQuoteOrganic: 60,
  minHolders: 500,
  minMcap: 150_000,
  maxMcap: 10_000_000,
  minBinStep: 80,
  maxBinStep: 125,
  blockedLaunchpads: [],
  minTokenAgeHours: null,
  maxTokenAgeHours: null,
  timeframe: "5m",
  category: "trending",
  pageSize: 50,
};

/** Exclusion sets/predicates the orchestrator builds from the DB + open positions. */
export interface Exclusions {
  now: number;
  occupiedPools: Set<string>;
  occupiedMints: Set<string>;
  cooldownPools: Set<string>;
  isBlacklisted: (mint: string) => boolean;
  isBlocklisted: (dev: string) => boolean;
}
```

- [ ] **Step 4: Run, confirm PASS.**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(screening): types + default config"`

---

## Task 2: scoreCandidate (pure)

**Files:** Create `src/screening/scoring.ts`; Test `test/screening/scoring.test.ts`.

- [ ] **Step 1: Write failing test `test/screening/scoring.test.ts`**

```typescript
import { expect, test } from "vitest";
import { scoreCandidate } from "../../src/screening/scoring.js";
import type { ScreenPool } from "../../src/screening/types.js";

const base: ScreenPool = {
  poolAddress: "P", name: "X-SOL", tvl: 50000, volume: 20000, feeActiveTvlRatio: 0.1,
  volatility: 0.2, binStep: 100, baseMint: "M", baseSymbol: "X", baseOrganic: 80,
  quoteOrganic: 90, mcap: 500000, holders: 1000, launchpad: null, dev: null,
  createdAt: null, hasCriticalWarnings: false, hasHighSupplyConcentration: false,
  hasHighSingleOwnership: false, quoteHasCriticalWarnings: false, poolType: "dlmm",
};

test("scoring formula: feeTvl*1000 + organic*10 + volume/100 + holders/100", () => {
  // 0.1*1000 + 80*10 + 20000/100 + 1000/100 = 100 + 800 + 200 + 10 = 1110
  expect(scoreCandidate(base)).toBeCloseTo(1110);
});

test("higher fee/tvl ranks higher", () => {
  const a = scoreCandidate({ ...base, feeActiveTvlRatio: 0.2 });
  const b = scoreCandidate({ ...base, feeActiveTvlRatio: 0.1 });
  expect(a).toBeGreaterThan(b);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/screening/scoring.test.ts`

- [ ] **Step 3: Implement `src/screening/scoring.ts`**

```typescript
import type { ScreenPool } from "./types.js";

/**
 * Rank score for a candidate pool (higher = better). Ported verbatim from meridian:
 * fee/active-TVL dominates, organic is a strong secondary, volume + holders are minor.
 */
export function scoreCandidate(p: ScreenPool): number {
  return (
    (p.feeActiveTvlRatio || 0) * 1000 +
    (p.baseOrganic || 0) * 10 +
    (p.volume || 0) / 100 +
    (p.holders || 0) / 100
  );
}
```

- [ ] **Step 4: Run, confirm PASS.**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(screening): scoreCandidate"`

---

## Task 3: rejectReason (pure hard filters)

**Files:** Create `src/screening/filters.ts`; Test `test/screening/filters.test.ts`.

- [ ] **Step 1: Write failing test `test/screening/filters.test.ts`**

```typescript
import { expect, test } from "vitest";
import { rejectReason } from "../../src/screening/filters.js";
import { DEFAULT_SCREENING_CONFIG, type ScreenPool, type Exclusions } from "../../src/screening/types.js";

const cfg = DEFAULT_SCREENING_CONFIG;

const ok: ScreenPool = {
  poolAddress: "PoolA", name: "X-SOL", tvl: 50000, volume: 20000, feeActiveTvlRatio: 0.1,
  volatility: 0.2, binStep: 100, baseMint: "MintX", baseSymbol: "X", baseOrganic: 80,
  quoteOrganic: 90, mcap: 500000, holders: 1000, launchpad: "pump.fun", dev: "DevA",
  createdAt: 1_000_000, hasCriticalWarnings: false, hasHighSupplyConcentration: false,
  hasHighSingleOwnership: false, quoteHasCriticalWarnings: false, poolType: "dlmm",
};

const noEx: Exclusions = {
  now: 2_000_000, occupiedPools: new Set(), occupiedMints: new Set(), cooldownPools: new Set(),
  isBlacklisted: () => false, isBlocklisted: () => false,
};

test("a clean pool passes (null reason)", () => {
  expect(rejectReason(ok, cfg, noEx)).toBeNull();
});

test("safety flags reject", () => {
  expect(rejectReason({ ...ok, hasCriticalWarnings: true }, cfg, noEx)).toMatch(/critical/i);
  expect(rejectReason({ ...ok, hasHighSupplyConcentration: true }, cfg, noEx)).toMatch(/concentration/i);
  expect(rejectReason({ ...ok, hasHighSingleOwnership: true }, cfg, noEx)).toMatch(/ownership/i);
  expect(rejectReason({ ...ok, quoteHasCriticalWarnings: true }, cfg, noEx)).toMatch(/quote/i);
  expect(rejectReason({ ...ok, poolType: "amm" }, cfg, noEx)).toMatch(/dlmm/i);
});

test("numeric range filters reject out-of-range", () => {
  expect(rejectReason({ ...ok, mcap: 1000 }, cfg, noEx)).toMatch(/mcap/i);
  expect(rejectReason({ ...ok, mcap: 99_000_000 }, cfg, noEx)).toMatch(/mcap/i);
  expect(rejectReason({ ...ok, holders: 10 }, cfg, noEx)).toMatch(/holders/i);
  expect(rejectReason({ ...ok, volume: 10 }, cfg, noEx)).toMatch(/volume/i);
  expect(rejectReason({ ...ok, tvl: 100 }, cfg, noEx)).toMatch(/tvl/i);
  expect(rejectReason({ ...ok, tvl: 999_999 }, cfg, noEx)).toMatch(/tvl/i);
  expect(rejectReason({ ...ok, binStep: 10 }, cfg, noEx)).toMatch(/bin/i);
  expect(rejectReason({ ...ok, binStep: 999 }, cfg, noEx)).toMatch(/bin/i);
  expect(rejectReason({ ...ok, feeActiveTvlRatio: 0.001 }, cfg, noEx)).toMatch(/fee/i);
  expect(rejectReason({ ...ok, volatility: 0 }, cfg, noEx)).toMatch(/volatil/i);
  expect(rejectReason({ ...ok, baseOrganic: 10 }, cfg, noEx)).toMatch(/organic/i);
  expect(rejectReason({ ...ok, quoteOrganic: 10 }, cfg, noEx)).toMatch(/organic/i);
});

test("blocked launchpad rejects", () => {
  const c = { ...cfg, blockedLaunchpads: ["pump.fun"] };
  expect(rejectReason(ok, c, noEx)).toMatch(/launchpad/i);
});

test("token age filters", () => {
  // minTokenAgeHours: pool must be OLDER than X hours → created before now - X*3600_000
  const cMin = { ...cfg, minTokenAgeHours: 1 };
  expect(rejectReason({ ...ok, createdAt: 2_000_000 - 1000 }, cMin, noEx)).toMatch(/age/i); // ~just created
  expect(rejectReason({ ...ok, createdAt: 2_000_000 - 2 * 3_600_000 }, cMin, noEx)).toBeNull(); // 2h old
});

test("exclusions reject", () => {
  expect(rejectReason(ok, cfg, { ...noEx, occupiedPools: new Set(["PoolA"]) })).toMatch(/position/i);
  expect(rejectReason(ok, cfg, { ...noEx, occupiedMints: new Set(["MintX"]) })).toMatch(/holding/i);
  expect(rejectReason(ok, cfg, { ...noEx, cooldownPools: new Set(["PoolA"]) })).toMatch(/cooldown/i);
  expect(rejectReason(ok, cfg, { ...noEx, isBlacklisted: (m) => m === "MintX" })).toMatch(/blacklist/i);
  expect(rejectReason(ok, cfg, { ...noEx, isBlocklisted: (d) => d === "DevA" })).toMatch(/block/i);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/screening/filters.test.ts`

- [ ] **Step 3: Implement `src/screening/filters.ts`**

```typescript
import type { Exclusions, ScreenPool, ScreeningConfig } from "./types.js";

function usableVolatility(n: number): boolean {
  return Number.isFinite(n) && n > 0;
}

function blockedLaunchpad(list: string[], launchpad: string | null): boolean {
  if (!launchpad) return false;
  return list.some((l) => l.toLowerCase() === launchpad.toLowerCase());
}

/**
 * Return a human-readable rejection reason, or null if the pool passes all hard
 * filters. Pure: every input is explicit (pool, config, exclusion sets).
 * Order matters only for which reason surfaces first; all are equivalent gates.
 */
export function rejectReason(p: ScreenPool, cfg: ScreeningConfig, ex: Exclusions): string | null {
  // Safety flags
  if (p.hasHighSupplyConcentration) return "base token has high supply concentration";
  if (p.hasCriticalWarnings) return "base token has critical warnings";
  if (p.quoteHasCriticalWarnings) return "quote token has critical warnings";
  if (p.hasHighSingleOwnership) return "base token has high single ownership";
  if (p.poolType && p.poolType !== "dlmm") return `pool_type ${p.poolType} is not dlmm`;

  // Market cap
  if (!Number.isFinite(p.mcap) || p.mcap < cfg.minMcap) return `mcap ${p.mcap} below minMcap ${cfg.minMcap}`;
  if (p.mcap > cfg.maxMcap) return `mcap ${p.mcap} above maxMcap ${cfg.maxMcap}`;

  // Holders / volume / TVL
  if (!Number.isFinite(p.holders) || p.holders < cfg.minHolders) return `holders ${p.holders} below minHolders ${cfg.minHolders}`;
  if (!Number.isFinite(p.volume) || p.volume < cfg.minVolume) return `volume ${p.volume} below minVolume ${cfg.minVolume}`;
  if (!Number.isFinite(p.tvl) || p.tvl < cfg.minTvl) return `TVL ${p.tvl} below minTvl ${cfg.minTvl}`;
  if (cfg.maxTvl != null && p.tvl > cfg.maxTvl) return `TVL ${p.tvl} above maxTvl ${cfg.maxTvl}`;

  // Bin step
  if (!Number.isFinite(p.binStep) || p.binStep < cfg.minBinStep) return `bin_step ${p.binStep} below minBinStep ${cfg.minBinStep}`;
  if (p.binStep > cfg.maxBinStep) return `bin_step ${p.binStep} above maxBinStep ${cfg.maxBinStep}`;

  // Fee/active-TVL ratio
  if (!Number.isFinite(p.feeActiveTvlRatio) || p.feeActiveTvlRatio < cfg.minFeeActiveTvlRatio)
    return `fee/active-TVL ${p.feeActiveTvlRatio} below minFeeActiveTvlRatio ${cfg.minFeeActiveTvlRatio}`;

  // Volatility usable
  if (!usableVolatility(p.volatility)) return `volatility ${p.volatility} is unusable`;

  // Organic scores
  if (!Number.isFinite(p.baseOrganic) || p.baseOrganic < cfg.minOrganic) return `base organic ${p.baseOrganic} below minOrganic ${cfg.minOrganic}`;
  if (!Number.isFinite(p.quoteOrganic) || p.quoteOrganic < cfg.minQuoteOrganic) return `quote organic ${p.quoteOrganic} below minQuoteOrganic ${cfg.minQuoteOrganic}`;

  // Blocked launchpad
  if (blockedLaunchpad(cfg.blockedLaunchpads, p.launchpad)) return `blocked launchpad (${p.launchpad})`;

  // Token age
  if (cfg.minTokenAgeHours != null) {
    const maxCreatedAt = ex.now - cfg.minTokenAgeHours * 3_600_000;
    if (p.createdAt == null || p.createdAt > maxCreatedAt) return `token age below minTokenAgeHours ${cfg.minTokenAgeHours}`;
  }
  if (cfg.maxTokenAgeHours != null) {
    const minCreatedAt = ex.now - cfg.maxTokenAgeHours * 3_600_000;
    if (p.createdAt == null || p.createdAt < minCreatedAt) return `token age above maxTokenAgeHours ${cfg.maxTokenAgeHours}`;
  }

  // Exclusions (state-dependent)
  if (ex.occupiedPools.has(p.poolAddress)) return "already have an open position in this pool";
  if (ex.occupiedMints.has(p.baseMint)) return "already holding this base token in another pool";
  if (ex.cooldownPools.has(p.poolAddress)) return "pool cooldown active";
  if (ex.isBlacklisted(p.baseMint)) return "token blacklisted";
  if (p.dev && ex.isBlocklisted(p.dev)) return "blocked deployer";

  return null;
}
```

- [ ] **Step 4: Run, confirm PASS.**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(screening): rejectReason hard filters"`

---

## Task 4: discoverPools (fetch + normalize)

**Files:** Create `src/screening/discovery.ts`; Test `test/screening/discovery.test.ts`.

- [ ] **Step 1: Write failing test `test/screening/discovery.test.ts`**

```typescript
import { expect, test, vi } from "vitest";
import { discoverPools, POOL_DISCOVERY_BASE } from "../../src/screening/discovery.js";
import { DEFAULT_SCREENING_CONFIG } from "../../src/screening/types.js";
import { makeTestContext } from "../helpers/chain.js";

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response;
}

const rawPool = {
  pool_address: "PoolA",
  name: "X-SOL",
  tvl: 50000,
  volume: 20000,
  fee_active_tvl_ratio: 0.1,
  volatility: 0.2,
  dlmm_params: { bin_step: 100 },
  base_token_holders: 1000,
  pool_type: "dlmm",
  base_token_has_critical_warnings: false,
  base_token_has_high_supply_concentration: false,
  base_token_has_high_single_ownership: false,
  quote_token_has_critical_warnings: false,
  token_x: { address: "MintX", symbol: "X", market_cap: 500000, organic_score: 80, launchpad: "pump.fun", dev: "DevA", created_at: 1_000_000 },
  token_y: { organic_score: 90 },
};

test("normalizes raw discovery JSON to ScreenPool", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [rawPool] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const pools = await discoverPools(ctx, DEFAULT_SCREENING_CONFIG);
  expect(pools).toHaveLength(1);
  const p = pools[0];
  expect(p.poolAddress).toBe("PoolA");
  expect(p.baseMint).toBe("MintX");
  expect(p.baseOrganic).toBe(80);
  expect(p.quoteOrganic).toBe(90);
  expect(p.binStep).toBe(100);
  expect(p.holders).toBe(1000);
  expect(p.dev).toBe("DevA");
});

test("calls the discovery endpoint with timeframe + category", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  await discoverPools(ctx, DEFAULT_SCREENING_CONFIG);
  const url = String((fetchImpl as any).mock.calls[0][0]);
  expect(url.startsWith(POOL_DISCOVERY_BASE)).toBe(true);
  expect(url).toContain("timeframe=5m");
  expect(url).toContain("category=trending");
});

test("http error returns empty array (no throw)", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({}, false)) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  expect(await discoverPools(ctx, DEFAULT_SCREENING_CONFIG)).toEqual([]);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/screening/discovery.test.ts`

- [ ] **Step 3: Implement `src/screening/discovery.ts`**

```typescript
import type { ChainContext } from "../chain/context.js";
import type { ScreenPool, ScreeningConfig } from "./types.js";

export const POOL_DISCOVERY_BASE = "https://pool-discovery-api.datapi.meteora.ag";

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

interface RawToken {
  address?: string;
  symbol?: string;
  market_cap?: number;
  organic_score?: number;
  launchpad?: string;
  dev?: string;
  created_at?: number;
}

interface RawPool {
  pool_address?: string;
  address?: string;
  name?: string;
  tvl?: number;
  active_tvl?: number;
  volume?: number;
  fee_active_tvl_ratio?: number;
  volatility?: number;
  dlmm_params?: { bin_step?: number };
  base_token_holders?: number;
  pool_type?: string;
  base_token_has_critical_warnings?: boolean;
  base_token_has_high_supply_concentration?: boolean;
  base_token_has_high_single_ownership?: boolean;
  quote_token_has_critical_warnings?: boolean;
  token_x?: RawToken;
  token_y?: RawToken;
}

function normalize(r: RawPool): ScreenPool {
  const x = r.token_x ?? {};
  const y = r.token_y ?? {};
  return {
    poolAddress: r.pool_address ?? r.address ?? "",
    name: r.name ?? "",
    tvl: num(r.tvl ?? r.active_tvl),
    volume: num(r.volume),
    feeActiveTvlRatio: num(r.fee_active_tvl_ratio),
    volatility: num(r.volatility),
    binStep: num(r.dlmm_params?.bin_step),
    baseMint: x.address ?? "",
    baseSymbol: x.symbol ?? "",
    baseOrganic: num(x.organic_score),
    quoteOrganic: num(y.organic_score),
    mcap: num(x.market_cap),
    holders: num(r.base_token_holders),
    launchpad: x.launchpad ?? null,
    dev: x.dev ?? null,
    createdAt: x.created_at != null ? num(x.created_at) : null,
    hasCriticalWarnings: r.base_token_has_critical_warnings === true,
    hasHighSupplyConcentration: r.base_token_has_high_supply_concentration === true,
    hasHighSingleOwnership: r.base_token_has_high_single_ownership === true,
    quoteHasCriticalWarnings: r.quote_token_has_critical_warnings === true,
    poolType: r.pool_type ?? null,
  };
}

/** Fetch trending DLMM pools from the Meteora Pool Discovery API and normalize them. */
export async function discoverPools(ctx: ChainContext, cfg: ScreeningConfig): Promise<ScreenPool[]> {
  const params = new URLSearchParams({
    page_size: String(cfg.pageSize),
    timeframe: cfg.timeframe,
    category: cfg.category,
  });
  try {
    const res = await ctx.fetchImpl(`${POOL_DISCOVERY_BASE}/pools?${params.toString()}`);
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: RawPool[] };
    return (body.data ?? []).map(normalize).filter((p) => p.poolAddress !== "");
  } catch {
    return [];
  }
}
```

- [ ] **Step 4: Run, confirm PASS (3 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(screening): discoverPools (Meteora discovery + normalize)"`

---

## Task 5: screenPools (orchestrator)

**Files:** Create `src/screening/screen.ts`; Test `test/screening/screen.test.ts`.

- [ ] **Step 1: Write failing test `test/screening/screen.test.ts`**

```typescript
import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../src/db/open.js";
import { insertPosition } from "../../src/db/repos/positions.js";
import { setCooldown } from "../../src/db/repos/cooldowns.js";
import { blacklistAdd, blocklistAdd } from "../../src/db/repos/lists.js";
import { screenPools } from "../../src/screening/screen.js";
import { makeTestContext } from "../helpers/chain.js";

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function raw(over: Record<string, unknown> = {}) {
  return {
    pool_address: "PoolA", name: "X-SOL", tvl: 50000, volume: 20000, fee_active_tvl_ratio: 0.1,
    volatility: 0.2, dlmm_params: { bin_step: 100 }, base_token_holders: 1000, pool_type: "dlmm",
    token_x: { address: "MintX", symbol: "X", market_cap: 500000, organic_score: 80, dev: "DevA" },
    token_y: { organic_score: 90 },
    ...over,
  };
}

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("returns ranked candidates, excludes nothing when DB empty", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [raw(), raw({ pool_address: "PoolB", fee_active_tvl_ratio: 0.2, token_x: { address: "MintY", symbol: "Y", market_cap: 500000, organic_score: 80, dev: "DevB" } })] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await screenPools(ctx, db, { now: 1000 });
  expect(out.candidates.map((c) => c.poolAddress)).toEqual(["PoolB", "PoolA"]); // higher fee/tvl first
  expect(out.candidates[0].score).toBeGreaterThan(out.candidates[1].score);
});

test("excludes occupied pools, occupied mints, cooldowns, blacklist, blocklist", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [raw()] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });

  // occupied pool
  insertPosition(db, { id: "pos1", pool: "PoolA", base_mint: "Other", quote_mint: "So111", strategy: "spot", bin_lower: 0, bin_upper: 1, deploy_amount_sol: 1, deploy_params: {}, deployed_at: 1 });
  let out = await screenPools(ctx, db, { now: 1000 });
  expect(out.candidates).toHaveLength(0);

  // fresh db: cooldown
  db = openDb(":memory:");
  setCooldown(db, "PoolA", 5000, "x");
  out = await screenPools(ctx, db, { now: 1000 });
  expect(out.candidates).toHaveLength(0);

  // fresh db: blacklist mint
  db = openDb(":memory:");
  blacklistAdd(db, "MintX", "rug", 1);
  out = await screenPools(ctx, db, { now: 1000 });
  expect(out.candidates).toHaveLength(0);

  // fresh db: blocklist dev
  db = openDb(":memory:");
  blocklistAdd(db, "DevA", "bad", 1);
  out = await screenPools(ctx, db, { now: 1000 });
  expect(out.candidates).toHaveLength(0);
});

test("respects limit", async () => {
  const data = Array.from({ length: 5 }, (_, i) => raw({ pool_address: `P${i}`, token_x: { address: `M${i}`, symbol: "X", market_cap: 500000, organic_score: 80, dev: `D${i}` } }));
  const fetchImpl = vi.fn(async () => jsonResponse({ data })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await screenPools(ctx, db, { now: 1000, limit: 2 });
  expect(out.candidates).toHaveLength(2);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/screening/screen.test.ts`

- [ ] **Step 3: Implement `src/screening/screen.ts`**

```typescript
import type { Database } from "better-sqlite3";
import type { ChainContext } from "../chain/context.js";
import { listOpenPositions } from "../db/repos/positions.js";
import { activeCooldownPools } from "../db/repos/cooldowns.js";
import { isBlacklisted, isBlocklisted } from "../db/repos/lists.js";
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
```

- [ ] **Step 4: Run, confirm PASS (3 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(screening): screenPools orchestrator with DB exclusions"`

---

## Task 6: token research (getTokenInfo, getTokenNarrative)

**Files:** Create `src/screening/token.ts`; Test `test/screening/token.test.ts`.

- [ ] **Step 1: Write failing test `test/screening/token.test.ts`**

```typescript
import { expect, test, vi } from "vitest";
import { getTokenInfo, getTokenNarrative, JUP_DATAPI } from "../../src/screening/token.js";
import { makeTestContext } from "../helpers/chain.js";

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response;
}

test("getTokenInfo maps Jupiter asset fields incl. audit bot/top holder pct", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse([
    { id: "MintX", name: "Tok", symbol: "TOK", mcap: 500000, usdPrice: 0.01, liquidity: 12345, holderCount: 1000, organicScore: 80, organicScoreLabel: "high", launchpad: "pump.fun", audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 42.5, botHoldersPercentage: 12.3 } },
  ])) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await getTokenInfo(ctx, "MintX");
  expect(out).toHaveLength(1);
  expect(out[0]).toMatchObject({ mint: "MintX", symbol: "TOK", holders: 1000, organic_score: 80 });
  expect(out[0].audit?.bot_holders_pct).toBeCloseTo(12.3);
  expect(out[0].audit?.top_holders_pct).toBeCloseTo(42.5);
  expect(String((fetchImpl as any).mock.calls[0][0])).toContain(`${JUP_DATAPI}/assets/search?query=MintX`);
});

test("getTokenInfo returns [] on http error", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse([], false)) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  expect(await getTokenInfo(ctx, "MintX")).toEqual([]);
});

test("getTokenNarrative returns narrative", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ narrative: "a dog coin", status: "success" })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await getTokenNarrative(ctx, "MintX");
  expect(out.narrative).toBe("a dog coin");
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/screening/token.test.ts`

- [ ] **Step 3: Implement `src/screening/token.ts`**

```typescript
import type { ChainContext } from "../chain/context.js";

export const JUP_DATAPI = "https://datapi.jup.ag/v1";

export interface TokenAudit {
  mint_disabled: boolean | undefined;
  freeze_disabled: boolean | undefined;
  top_holders_pct: number | null;
  bot_holders_pct: number | null;
}

export interface TokenInfo {
  mint: string;
  name: string;
  symbol: string;
  mcap: number | null;
  price: number | null;
  liquidity: number | null;
  holders: number | null;
  organic_score: number | null;
  organic_label: string | null;
  launchpad: string | null;
  audit: TokenAudit | null;
}

interface RawAsset {
  id?: string;
  name?: string;
  symbol?: string;
  mcap?: number;
  usdPrice?: number;
  liquidity?: number;
  holderCount?: number;
  organicScore?: number;
  organicScoreLabel?: string;
  launchpad?: string;
  audit?: {
    mintAuthorityDisabled?: boolean;
    freezeAuthorityDisabled?: boolean;
    topHoldersPercentage?: number;
    botHoldersPercentage?: number;
  };
}

function mapAsset(t: RawAsset): TokenInfo {
  return {
    mint: t.id ?? "",
    name: t.name ?? "",
    symbol: t.symbol ?? "",
    mcap: t.mcap ?? null,
    price: t.usdPrice ?? null,
    liquidity: t.liquidity ?? null,
    holders: t.holderCount ?? null,
    organic_score: t.organicScore ?? null,
    organic_label: t.organicScoreLabel ?? null,
    launchpad: t.launchpad ?? null,
    audit: t.audit
      ? {
          mint_disabled: t.audit.mintAuthorityDisabled,
          freeze_disabled: t.audit.freezeAuthorityDisabled,
          top_holders_pct: t.audit.topHoldersPercentage ?? null,
          bot_holders_pct: t.audit.botHoldersPercentage ?? null,
        }
      : null,
  };
}

/** Search Jupiter for token assets by mint/symbol/name. Returns [] on failure. */
export async function getTokenInfo(ctx: ChainContext, query: string): Promise<TokenInfo[]> {
  try {
    const res = await ctx.fetchImpl(`${JUP_DATAPI}/assets/search?query=${encodeURIComponent(query)}`);
    if (!res.ok) return [];
    const body = (await res.json()) as RawAsset[];
    return (Array.isArray(body) ? body : []).map(mapAsset);
  } catch {
    return [];
  }
}

export interface TokenNarrative {
  mint: string;
  narrative: string | null;
  status: string | null;
}

/** Fetch the ChainInsight narrative for a mint. Returns nulls on failure. */
export async function getTokenNarrative(ctx: ChainContext, mint: string): Promise<TokenNarrative> {
  try {
    const res = await ctx.fetchImpl(`${JUP_DATAPI}/chaininsight/narrative/${mint}`);
    if (!res.ok) return { mint, narrative: null, status: null };
    const body = (await res.json()) as { narrative?: string; status?: string };
    return { mint, narrative: body.narrative ?? null, status: body.status ?? null };
  } catch {
    return { mint, narrative: null, status: null };
  }
}
```

- [ ] **Step 4: Run, confirm PASS (3 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(screening): token research (info + narrative)"`

---

## Task 7: getPoolFeePerTvl24h (guardian LOW_YIELD source)

**Files:** Create `src/screening/feeMetrics.ts`; Test `test/screening/feeMetrics.test.ts`.

- [ ] **Step 1: Write failing test `test/screening/feeMetrics.test.ts`**

```typescript
import { expect, test, vi } from "vitest";
import { getPoolFeePerTvl24h } from "../../src/screening/feeMetrics.js";
import { makeTestContext } from "../helpers/chain.js";

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response;
}

test("fetches the pool at 24h timeframe and returns fee_active_tvl_ratio", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ pool_address: "PoolA", fee_active_tvl_ratio: 0.08 }] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const out = await getPoolFeePerTvl24h(ctx, "PoolA");
  expect(out).toBeCloseTo(0.08);
  const url = String((fetchImpl as any).mock.calls[0][0]);
  expect(url).toContain("timeframe=24h");
  expect(url).toContain("PoolA");
});

test("returns null when pool not found or http error", async () => {
  const err = makeTestContext({ fetchImpl: (vi.fn(async () => jsonResponse({}, false)) as unknown as typeof fetch) });
  expect(await getPoolFeePerTvl24h(err, "PoolA")).toBeNull();
  const empty = makeTestContext({ fetchImpl: (vi.fn(async () => jsonResponse({ data: [] })) as unknown as typeof fetch) });
  expect(await getPoolFeePerTvl24h(empty, "PoolA")).toBeNull();
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/screening/feeMetrics.test.ts`

- [ ] **Step 3: Implement `src/screening/feeMetrics.ts`**

```typescript
import type { ChainContext } from "../chain/context.js";
import { POOL_DISCOVERY_BASE } from "./discovery.js";

/**
 * The pool's fee/active-TVL ratio over the trailing 24h (a fraction, 0.05 = 5%).
 * The guardian's LOW_YIELD rule compares this against lowYieldThreshold.
 * Returns null when the pool is not found or the API errors.
 */
export async function getPoolFeePerTvl24h(ctx: ChainContext, poolAddress: string): Promise<number | null> {
  const params = new URLSearchParams({
    page_size: "1",
    timeframe: "24h",
    filter_by: `pool_address=${poolAddress}`,
  });
  try {
    const res = await ctx.fetchImpl(`${POOL_DISCOVERY_BASE}/pools?${params.toString()}`);
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: Array<{ fee_active_tvl_ratio?: number }> };
    const row = body.data?.[0];
    if (!row || typeof row.fee_active_tvl_ratio !== "number") return null;
    return row.fee_active_tvl_ratio;
  } catch {
    return null;
  }
}
```

- [ ] **Step 4: Run, confirm PASS (2 tests).**
- [ ] **Step 5: Run FULL suite `npm test` + `npm run typecheck` (all green).**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(screening): getPoolFeePerTvl24h for guardian LOW_YIELD"`

---

## Done criteria

- `npm test` green: Plans 1–4 suites + screening tests.
- `scoreCandidate` and `rejectReason` are pure and exhaustively tested.
- `screenPools` excludes occupied pools/mints, cooldown pools, blacklisted mints, and blocklisted devs using the DB, applies all hard filters, and returns top-N ranked candidates.
- Discovery + token research + fee metrics all use `ctx.fetchImpl` (no network in tests) and degrade to empty/null on HTTP errors (never throw — the guardian/MCP can't crash).
- `getPoolFeePerTvl24h` returns a fraction matching the rule engine's `lowYieldThreshold` scale.
- Note for Plan 6/7: `screenPools` is the `screen_pools` MCP tool; `getPoolFeePerTvl24h` feeds the guardian's PositionState.feePerTvl24h; DB-backed override of `ScreeningConfig` is wired in the MCP `update_config` plan.
```
