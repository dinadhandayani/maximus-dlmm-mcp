# Maximus Strategy Knowledge + Sizing Implementation Plan

> ⚠️ **PARTIALLY SUPERSEDED (2026-06-22).** The strategy *catalog* tasks in this
> plan are obsolete — `catalog.ts` and `get_strategies` were removed. The sizing
> (`sizingGuard`), entry (`entryGate`), and watchTrigger tasks remain relevant.
> See `docs/strategy-recipes.md` and `CLAUDE.md`.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the harness the strategy knowledge to choose (a catalog + sizing framework + live signals) and give maximus the one deterministic guardrail — a hard size cap enforced in `deploy_position`.

**Architecture:** A new pure `src/strategy/` module (catalog + sizing), `priceChangePct`/`priceTrend` enrichment in screening, sizing keys in runtime config, and three touch-points in `src/mcp/tools.ts` (`get_strategies`, `get_sizing`, and a `sizingGuard` in `deploy_position`). No new dependencies; everything unit-testable against fakes.

**Tech Stack:** TypeScript, Node ESM, `vitest`. Builds on the existing maximus modules (db config repo, screening, mcp tools, chain balances).

Spec: `docs/superpowers/specs/2026-06-16-maximus-strategy-knowledge-design.md`. This is sub-project 1 of 3.

---

## File Structure

- `src/db/repos/config.ts` — MODIFY: `SizingMode` type + 9 sizing keys on `RuntimeConfig`/`DEFAULT_CONFIG`.
- `src/strategy/catalog.ts` — CREATE: `StrategyDef` types + `STRATEGIES`.
- `src/strategy/sizing.ts` — CREATE: `SizingConfig`, `suggestSizing`, `sizingGuard`.
- `src/screening/types.ts` — MODIFY: `priceChangePct` + `priceTrend` on `ScreenPool`.
- `src/screening/discovery.ts` — MODIFY: normalize the two new fields.
- `src/mcp/tools.ts` — MODIFY: `get_strategies`, `get_sizing`, widen `update_config`, `deploy_position` guard.
- `test/**` — matching specs.

---

## Task 1: sizing config keys

**Files:**
- Modify: `src/db/repos/config.ts`
- Modify test: `test/db/repos/config.test.ts`

- [ ] **Step 1: Add a failing test to `test/db/repos/config.test.ts`** (append, keep existing):

```typescript
test("sizing defaults seed and sizingMode round-trips as a string", () => {
  expect(DEFAULT_CONFIG.sizingMode).toBe("flat");
  expect(DEFAULT_CONFIG.lowMcapMaxSol).toBe(40);
  expect(DEFAULT_CONFIG.maxWalletFraction).toBe(0.5);
  seedDefaults(db);
  expect(getConfig(db).baseSizeSol).toBe(1);
  setConfig(db, "sizingMode", "compound");
  expect(getConfig(db).sizingMode).toBe("compound");
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/db/repos/config.test.ts`

- [ ] **Step 3: Edit `src/db/repos/config.ts`**

Add above the `RuntimeConfig` interface:
```typescript
export type SizingMode = "flat" | "compound";
```
Add these fields to the `RuntimeConfig` interface (after the existing `guardianIntervalMs` line):
```typescript
  // ── sizing framework ──
  sizingMode: SizingMode;       // flat per-position size, or compound (grow with bankroll)
  baseSizeSol: number;          // flat per-position SOL
  compoundFraction: number;     // compound per-position = walletSol * this
  stage2MinSol: number;         // wallet >= this -> stage 2
  stage3MinSol: number;         // wallet >= this -> stage 3
  maxWalletFraction: number;    // hard cap: per-position <= walletSol * this
  lowMcapThreshold: number;     // mcap below this is "low"
  lowMcapMaxSol: number;        // hard cap for low-mcap positions
  maxPositionSol: number;       // global hard cap
```
Add these to `DEFAULT_CONFIG` (after `guardianIntervalMs`):
```typescript
  sizingMode: "flat",
  baseSizeSol: 1,
  compoundFraction: 0.1,
  stage2MinSol: 10,
  stage3MinSol: 100,
  maxWalletFraction: 0.5,
  lowMcapThreshold: 1_000_000,
  lowMcapMaxSol: 40,
  maxPositionSol: 100,
```

- [ ] **Step 4: Run, confirm PASS.** `npx vitest run test/db/repos/config.test.ts`
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(config): sizing framework keys"`

---

## Task 2: strategy catalog

**Files:**
- Create: `src/strategy/catalog.ts`
- Test: `test/strategy/catalog.test.ts`

- [ ] **Step 1: Write failing test `test/strategy/catalog.test.ts`**

```typescript
import { expect, test } from "vitest";
import { STRATEGIES } from "../../src/strategy/catalog.js";

test("catalog has the six named strategies", () => {
  const ids = STRATEGIES.map((s) => s.id).sort();
  expect(ids).toEqual(["bid_ask_flip", "retrace_bid_ask", "spot_on_dump", "spot_wide", "tight_range_spot", "token_side"]);
});

test("executableNow is false exactly for token_side and bid_ask_flip", () => {
  const notExecutable = STRATEGIES.filter((s) => !s.executableNow).map((s) => s.id).sort();
  expect(notExecutable).toEqual(["bid_ask_flip", "token_side"]);
});

test("every strategy has required fields", () => {
  for (const s of STRATEGIES) {
    expect(s.id.length).toBeGreaterThan(0);
    expect(s.stages.length).toBeGreaterThan(0);
    expect(["sol", "token", "sol_to_token"]).toContain(s.side);
    expect(["spot", "bid_ask", "curve"]).toContain(s.strategyType);
    expect(typeof s.range.binsBelow).toBe("number");
    expect(typeof s.range.binsAbove).toBe("number");
    expect(Array.isArray(s.entrySignals)).toBe(true);
    expect(s.riskNote.length).toBeGreaterThan(0);
  }
});

test("bid_ask_flip is the only managed strategy", () => {
  expect(STRATEGIES.filter((s) => s.managed).map((s) => s.id)).toEqual(["bid_ask_flip"]);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/strategy/catalog.test.ts`

- [ ] **Step 3: Implement `src/strategy/catalog.ts`**

```typescript
export type StratSide = "sol" | "token" | "sol_to_token";
export type StratType = "spot" | "bid_ask" | "curve";

export interface RangeRecipe {
  binsBelow: number;
  binsAbove: number;
  note?: string;
}

export interface EntrySignal {
  signal: string;
  op?: ">=" | "<=" | ">" | "<";
  value?: number;
  note?: string;
}

export interface StrategyDef {
  id: string;
  label: string;
  stages: number[];
  side: StratSide;
  strategyType: StratType;
  range: RangeRecipe;
  entrySignals: EntrySignal[];
  managed: boolean;
  executableNow: boolean;
  riskNote: string;
}

/**
 * The named LP strategies the harness chooses among. `side: "sol"` places
 * liquidity below the active bin (SOL bids); `side: "token"` above it (token
 * asks). `range` feeds straight into deploy_position's binsBelow/binsAbove.
 */
export const STRATEGIES: StrategyDef[] = [
  {
    id: "tight_range_spot",
    label: "Tight Range Spot",
    stages: [1],
    side: "sol",
    strategyType: "spot",
    range: { binsBelow: 25, binsAbove: 0 },
    entrySignals: [
      { signal: "priceChangePct", op: ">=", value: 0, note: "token pumping" },
      { signal: "volume", op: ">=", value: 100000, note: "vol >= $100k / 5m" },
      { signal: "narrative", note: "good narrative" },
    ],
    managed: false,
    executableNow: true,
    riskNote: "Single-side SOL on a pumping token; out of range if it keeps climbing away.",
  },
  {
    id: "spot_on_dump",
    label: "Spot on Dump",
    stages: [2],
    side: "sol",
    strategyType: "spot",
    range: { binsBelow: 30, binsAbove: 0 },
    entrySignals: [
      { signal: "priceChangePct", op: "<=", value: -30, note: "dump >= 30% / 5m" },
      { signal: "volume", op: ">=", value: 100000, note: "vol >= $100k / 5m" },
      { signal: "retrace", note: "healthy dump (top holder selling); must retrace" },
    ],
    managed: false,
    executableNow: true,
    riskNote: "Buying a dip; if it keeps dumping you accumulate a falling token.",
  },
  {
    id: "retrace_bid_ask",
    label: "Retrace Bid-Ask",
    stages: [2],
    side: "sol",
    strategyType: "bid_ask",
    range: { binsBelow: 20, binsAbove: 0 },
    entrySignals: [{ signal: "priceChangePct", op: ">=", value: 0, note: "token pumping" }],
    managed: false,
    executableNow: true,
    riskNote: "Bid-ask tight range on a pump; concentrated, sharp moves whipsaw fees.",
  },
  {
    id: "spot_wide",
    label: "Spot Wide (Evil Panda)",
    stages: [3],
    side: "sol",
    strategyType: "spot",
    range: { binsBelow: 60, binsAbove: 0, note: "approximates -80%/-90%; refined by the %-range helper (sub-project 2)" },
    entrySignals: [{ signal: "priceChangePct", op: ">=", value: 0, note: "token pumping; mcap-capped by sizingGuard" }],
    managed: false,
    executableNow: true,
    riskNote: "Wide single-side SOL; big-size play, capped to <=40 SOL under 1M mcap.",
  },
  {
    id: "token_side",
    label: "Token Side",
    stages: [1],
    side: "token",
    strategyType: "spot",
    range: { binsBelow: 0, binsAbove: 25 },
    entrySignals: [{ signal: "token", note: "runner at bottom, or dumped 50-70% with healthy community" }],
    managed: false,
    executableNow: false,
    riskNote: "Holds the token (bought first); directional risk on top of LP. Execution lands in sub-project 2.",
  },
  {
    id: "bid_ask_flip",
    label: "Bid-Ask Flip",
    stages: [1],
    side: "sol_to_token",
    strategyType: "bid_ask",
    range: { binsBelow: 20, binsAbove: 0 },
    entrySignals: [{ signal: "flip", note: "single-side SOL entry; flips to token-only on conversion" }],
    managed: true,
    executableNow: false,
    riskNote: "Multi-leg managed flip; execution lands in sub-project 3.",
  },
];
```

- [ ] **Step 4: Run, confirm PASS (4 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(strategy): strategy catalog"`

---

## Task 3: sizing (suggest + guard)

**Files:**
- Create: `src/strategy/sizing.ts`
- Test: `test/strategy/sizing.test.ts`

- [ ] **Step 1: Write failing test `test/strategy/sizing.test.ts`**

```typescript
import { expect, test } from "vitest";
import { suggestSizing, sizingGuard, type SizingConfig } from "../../src/strategy/sizing.js";

const cfg: SizingConfig = {
  sizingMode: "flat",
  baseSizeSol: 1,
  compoundFraction: 0.1,
  stage2MinSol: 10,
  stage3MinSol: 100,
  maxWalletFraction: 0.5,
  lowMcapThreshold: 1_000_000,
  lowMcapMaxSol: 40,
  maxPositionSol: 100,
};

test("suggestSizing flat returns baseSizeSol; stages from wallet thresholds", () => {
  expect(suggestSizing(5, cfg)).toMatchObject({ stage: 1, perPositionSol: 1, mode: "flat" });
  expect(suggestSizing(10, cfg).stage).toBe(2);
  expect(suggestSizing(100, cfg).stage).toBe(3);
});

test("suggestSizing compound = walletSol * compoundFraction, clamped to maxWalletFraction", () => {
  const c = { ...cfg, sizingMode: "compound" as const };
  expect(suggestSizing(50, c).perPositionSol).toBeCloseTo(5); // 50 * 0.1
  // huge compoundFraction clamps to walletSol * maxWalletFraction
  const greedy = { ...c, compoundFraction: 0.9 };
  expect(suggestSizing(50, greedy).perPositionSol).toBeCloseTo(25); // min(45, 50*0.5)
});

test("sizingGuard happy path", () => {
  expect(sizingGuard(5, 5_000_000, 100, cfg)).toEqual({ ok: true });
});

test("sizingGuard rejects non-positive and over-wallet", () => {
  expect(sizingGuard(0, 5_000_000, 100, cfg).ok).toBe(false);
  expect(sizingGuard(200, 5_000_000, 100, cfg).reason).toMatch(/wallet balance/i);
});

test("sizingGuard enforces maxWalletFraction", () => {
  // wallet 100, fraction 0.5 → cap 50; 60 rejected
  const r = sizingGuard(60, 5_000_000, 100, cfg);
  expect(r.ok).toBe(false);
  expect(r.reason).toMatch(/maxWalletFraction/i);
});

test("sizingGuard enforces low-mcap cap at the boundary", () => {
  // low mcap (<1M): 40 passes, 41 rejected (wallet large enough that fraction isn't the binding limit)
  expect(sizingGuard(40, 500_000, 1000, cfg).ok).toBe(true);
  const r = sizingGuard(41, 500_000, 1000, cfg);
  expect(r.ok).toBe(false);
  expect(r.reason).toMatch(/low-mcap/i);
});

test("sizingGuard enforces global maxPositionSol", () => {
  // high mcap so low-mcap cap doesn't apply; wallet huge so fraction doesn't bind
  const r = sizingGuard(150, 5_000_000, 10_000, cfg);
  expect(r.ok).toBe(false);
  expect(r.reason).toMatch(/maxPositionSol/i);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/strategy/sizing.test.ts`

- [ ] **Step 3: Implement `src/strategy/sizing.ts`**

```typescript
import type { RuntimeConfig, SizingMode } from "../db/repos/config.js";

export type { SizingMode };

/** The slice of runtime config the sizing logic reads. */
export type SizingConfig = Pick<
  RuntimeConfig,
  | "sizingMode"
  | "baseSizeSol"
  | "compoundFraction"
  | "stage2MinSol"
  | "stage3MinSol"
  | "maxWalletFraction"
  | "lowMcapThreshold"
  | "lowMcapMaxSol"
  | "maxPositionSol"
>;

export interface SizingSuggestion {
  stage: number;
  mode: SizingMode;
  perPositionSol: number;
  walletSol: number;
}

export interface GuardResult {
  ok: boolean;
  reason?: string;
}

/** Advisory per-position size for the wallet + mode. Flat = fixed base; compound =
 *  a fraction of the bankroll. Always clamped to walletSol * maxWalletFraction. */
export function suggestSizing(walletSol: number, cfg: SizingConfig): SizingSuggestion {
  const stage = walletSol >= cfg.stage3MinSol ? 3 : walletSol >= cfg.stage2MinSol ? 2 : 1;
  const raw = cfg.sizingMode === "compound" ? walletSol * cfg.compoundFraction : cfg.baseSizeSol;
  const perPositionSol = Math.min(raw, walletSol * cfg.maxWalletFraction);
  return { stage, mode: cfg.sizingMode, perPositionSol, walletSol };
}

/** The hard size guardrail deploy_position enforces. First failing check wins. */
export function sizingGuard(amountSol: number, mcap: number, walletSol: number, cfg: SizingConfig): GuardResult {
  if (!(amountSol > 0)) return { ok: false, reason: "amount must be positive" };
  if (amountSol > walletSol) return { ok: false, reason: "exceeds wallet balance" };
  if (amountSol > walletSol * cfg.maxWalletFraction)
    return { ok: false, reason: `exceeds maxWalletFraction (${cfg.maxWalletFraction})` };
  if (mcap < cfg.lowMcapThreshold && amountSol > cfg.lowMcapMaxSol)
    return { ok: false, reason: `low-mcap cap: <= ${cfg.lowMcapMaxSol} SOL under ${cfg.lowMcapThreshold} mcap` };
  if (amountSol > cfg.maxPositionSol) return { ok: false, reason: `exceeds maxPositionSol (${cfg.maxPositionSol})` };
  return { ok: true };
}
```

- [ ] **Step 4: Run, confirm PASS (7 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(strategy): suggestSizing + sizingGuard"`

---

## Task 4: signal enrichment

**Files:**
- Modify: `src/screening/types.ts`, `src/screening/discovery.ts`
- Modify test: `test/screening/discovery.test.ts`

- [ ] **Step 1: Add a failing test to `test/screening/discovery.test.ts`** (append, keep existing):

(This file already imports `vi`, `discoverPools`, `DEFAULT_SCREENING_CONFIG`, and `makeTestContext` at the top — reuse them. Add a small local `jsonResponse` if the file doesn't already have one; the existing discovery tests define one, so reuse it.)

```typescript
test("normalizes priceChangePct and priceTrend", async () => {
  const raw = {
    pool_address: "PoolA", name: "X-SOL", tvl: 50000, volume: 20000, fee_active_tvl_ratio: 0.1,
    volatility: 0.2, dlmm_params: { bin_step: 100 }, base_token_holders: 1000, pool_type: "dlmm",
    pool_price_change_pct: -42.5, price_trend: "down",
    token_x: { address: "MintX", symbol: "X", market_cap: 500000, organic_score: 80 },
    token_y: { organic_score: 90 },
  };
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [raw] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const pools = await discoverPools(ctx, DEFAULT_SCREENING_CONFIG);
  expect(pools[0].priceChangePct).toBeCloseTo(-42.5);
  expect(pools[0].priceTrend).toBe("down");
});

test("priceChangePct defaults to 0 and priceTrend to null when absent", async () => {
  const raw = { pool_address: "PoolB", dlmm_params: { bin_step: 100 }, token_x: { address: "M" }, token_y: {} };
  const fetchImpl = vi.fn(async () => jsonResponse({ data: [raw] })) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl });
  const pools = await discoverPools(ctx, DEFAULT_SCREENING_CONFIG);
  expect(pools[0].priceChangePct).toBe(0);
  expect(pools[0].priceTrend).toBeNull();
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/screening/discovery.test.ts`

- [ ] **Step 3: Edit `src/screening/types.ts`**

Add to the `ScreenPool` interface (after `poolType`):
```typescript
  priceChangePct: number;
  priceTrend: string | null;
```

- [ ] **Step 4: Edit `src/screening/discovery.ts`**

Add to the `RawPool` interface:
```typescript
  pool_price_change_pct?: number;
  price_trend?: string;
```
In `normalize(r)`, add to the returned object (after `poolType`):
```typescript
    priceChangePct: Number.isFinite(num(r.pool_price_change_pct)) ? num(r.pool_price_change_pct) : 0,
    priceTrend: r.price_trend ?? null,
```
(`num` already returns `NaN` for missing; the `isFinite` guard maps that to `0`.)

- [ ] **Step 5: Run, confirm PASS.** `npx vitest run test/screening/discovery.test.ts`
- [ ] **Step 6: `npm run typecheck && npm test` green.**
- [ ] **Step 7: Commit** `git add -A && git commit -m "feat(screening): surface priceChangePct + priceTrend signals"`

---

## Task 5: get_strategies + get_sizing + widen update_config

**Files:**
- Modify: `src/mcp/tools.ts`
- Modify test: `test/mcp/tools.test.ts`

- [ ] **Step 1: Add failing tests to `test/mcp/tools.test.ts`** (append, keep existing):

```typescript
test("get_strategies returns the catalog and filters executableOnly", async () => {
  const ctx = makeTestContext();
  const all = (await tools.get_strategies.handler(tc(ctx), {})) as { id: string }[];
  expect(all.length).toBe(6);
  const exec = (await tools.get_strategies.handler(tc(ctx), { executableOnly: true })) as { id: string }[];
  expect(exec.map((s) => s.id).sort()).toEqual(["retrace_bid_ask", "spot_on_dump", "spot_wide", "tight_range_spot"]);
});

test("update_config accepts the string sizingMode", async () => {
  const ctx = makeTestContext();
  await tools.update_config.handler(tc(ctx), { key: "sizingMode", value: "compound" });
  expect(getConfig(db).sizingMode).toBe("compound");
  await tools.update_config.handler(tc(ctx), { key: "slPct", value: -30 });
  expect(getConfig(db).slPct).toBe(-30);
});

test("get_sizing returns a suggestion from wallet balance + config", async () => {
  // rpc balance path: no helius key → connection.getBalance
  const ctx = makeTestContext({
    connection: { getBalance: async () => 50_000_000_000, getParsedTokenAccountsByOwner: async () => ({ value: [] }) } as any,
  });
  const out = (await tools.get_sizing.handler(tc(ctx), {})) as { stage: number; walletSol: number; perPositionSol: number };
  expect(out.walletSol).toBeCloseTo(50);
  expect(out.stage).toBe(2); // 50 >= stage2MinSol(10), < stage3MinSol(100)
  expect(out.perPositionSol).toBe(1); // flat default
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/mcp/tools.test.ts`

- [ ] **Step 3: Edit `src/mcp/tools.ts`**

Add imports at the top (with the other imports):
```typescript
import { STRATEGIES } from "../strategy/catalog.js";
import { suggestSizing } from "../strategy/sizing.js";
```

Widen `update_config`'s schema + handler. Replace the existing `update_config` tool with:
```typescript
    update_config: {
      description: "Update one runtime config key (e.g. slPct, sizingMode, oorWaitMinutes).",
      inputSchema: { key: z.string(), value: z.union([z.number(), z.string()]) },
      handler: async (t, a) => {
        const key = a.key as string;
        if (!(key in DEFAULT_CONFIG)) return { success: false, error: `unknown config key: ${key}` };
        setConfig(t.db, key as keyof RuntimeConfig, a.value as RuntimeConfig[keyof RuntimeConfig]);
        return { success: true, key, value: a.value };
      },
    },
```

Add two new read tools inside the registry (alongside the other read tools):
```typescript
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
```
(`getConfig`, `getWalletBalances`, `DEFAULT_CONFIG`, `RuntimeConfig`, `setConfig` are already imported.)

- [ ] **Step 4: Run, confirm PASS (3 new tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(mcp): get_strategies + get_sizing; string config values"`

---

## Task 6: deploy_position sizing guard

**Files:**
- Modify: `src/mcp/tools.ts`
- Modify test: `test/mcp/tools.test.ts`

- [ ] **Step 1: Update the EXISTING deploy test + add a refusal test in `test/mcp/tools.test.ts`**

The existing `"deploy_position runs deploy, inserts position, logs harness decision"` test must now pass `mcap` and give the wallet a balance (deploy now reads it for the guard). Edit that test's `ctx2` to add balance stubs to its `connection`, and add `mcap` to the args:

In that test, change the `connection` in `ctx2` from `{ getMultipleAccountsInfo: ... }` to also include balance methods:
```typescript
    connection: {
      getMultipleAccountsInfo: vi.fn(async () => [{ data: [] }]),
      getBalance: async () => 100_000_000_000, // 100 SOL
      getParsedTokenAccountsByOwner: async () => ({ value: [] }),
    } as any,
```
and change the deploy args object to include `mcap: 5_000_000`:
```typescript
  const res = (await tools.deploy_position.handler(tc(ctx2), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", strategy: "spot", amountSol: 1, binsBelow: 10, binsAbove: 10, mcap: 5_000_000,
  })) as { success: boolean; position?: string };
```

Then append a new refusal test:
```typescript
test("deploy_position refuses an oversized deploy (sizing guard), no chain call", async () => {
  const created = vi.fn();
  const ctx = makeTestContext({
    dryRun: false,
    connection: { getBalance: async () => 1_000_000_000, getParsedTokenAccountsByOwner: async () => ({ value: [] }) } as any,
    sdk: { DLMM: { create: created, getAllLbPairPositionsByUser: async () => new Map() } } as any,
  });
  // wallet ~1 SOL; ask 50 SOL → exceeds wallet balance
  const res = (await tools.deploy_position.handler(tc(ctx), {
    poolAddress: "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC",
    baseMint: "MintX", strategy: "spot", amountSol: 50, binsBelow: 10, binsAbove: 10, mcap: 500000,
  })) as { success: boolean; error?: string };
  expect(res.success).toBe(false);
  expect(res.error).toBeTruthy();
  expect(created).not.toHaveBeenCalled(); // never touched the chain
  expect(recentDecisions(db, 5)[0].action).toBe("deploy_position"); // refusal logged
});
```

- [ ] **Step 2: Run, confirm FAIL** (deploy_position has no `mcap` / no guard yet). `npx vitest run test/mcp/tools.test.ts`

- [ ] **Step 3: Edit `src/mcp/tools.ts` — add the guard to `deploy_position`**

Add the import (with the other strategy import):
```typescript
import { sizingGuard } from "../strategy/sizing.js";
```
In the `deploy_position` tool: add `mcap: z.number()` to `inputSchema` (after `amountSol`), and at the very start of the `runExclusive` callback (before calling `deployPosition`), add the guard:
```typescript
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
          const res = await deployPosition(t.ctx, {
            // ... existing deployPosition call unchanged ...
```
Keep the rest of the deploy handler exactly as it is (the existing `deployPosition` call, insert-on-success, the success `appendDecision`, `return res`). The guard block is inserted at the top of the callback and returns early on refusal.

- [ ] **Step 4: Run, confirm PASS** (the updated deploy test + the new refusal test). `npx vitest run test/mcp/tools.test.ts`
- [ ] **Step 5: Run FULL suite `npm test` + `npm run typecheck` + `npm run build` (all green).**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(mcp): enforce sizingGuard in deploy_position"`

---

## Done criteria

- `npm test` green: existing suites + catalog + sizing + signal + new MCP tests.
- The strategy catalog exposes all six strategies with `executableNow` flags; `get_strategies` serves it (filterable).
- `suggestSizing` advises stage + per-position size (flat/compound, clamped); `sizingGuard` enforces the hard caps (positive, wallet balance, wallet fraction, low-mcap, global) at each boundary.
- `screen_pools` candidates now carry `priceChangePct` + `priceTrend` so the harness can match dump/pump strategies.
- `deploy_position` requires `mcap`, reads wallet SOL, and **refuses an oversized deploy without touching the chain**, logging the refusal.
- `update_config` accepts the string `sizingMode`.
- Note for sub-project 2: `spot_wide`'s 60-bin approximation and `token_side` execution are what the `%-range` helper + token-side deploy replace next.
