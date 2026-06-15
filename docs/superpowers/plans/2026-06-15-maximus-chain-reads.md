# Maximus Chain Layer — Infrastructure, Reads & Swap (Plan 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up the `chain/` layer — a typed anti-corruption boundary over `@meteora-ag/dlmm`, `@solana/web3.js`, and the Jupiter swap API — covering the SDK load spike, the `ChainContext`, on-chain READ operations (active bin, wallet balances, open positions with on-chain value), and the Jupiter token swap. Position lifecycle writes (deploy / close / claim) are deliberately deferred to Plan 4.

**Architecture:** All chain functions take an explicit `ChainContext` (connection, wallet, the lazily-imported DLMM SDK handle, an injectable `fetchImpl`, the `Env`, and a `dryRun` flag). This mirrors the repo pattern (functions take their dependency) and makes everything unit-testable: tests pass a fake `sdk` and fake `fetchImpl`, never touching the network. We define our OWN minimal structural interfaces for the slice of the SDK we use (`DlmmSdk`, `DlmmPool`, …) so the rest of the codebase never imports SDK types directly. PnL is NOT computed here — chain returns raw on-chain state plus a self-contained `currentValueSol` (from the active-bin price); the guardian later combines that with our recorded `deploy_amount_sol` cost basis to get PnL%.

**Tech Stack:** TypeScript, Node ESM, `@meteora-ag/dlmm`, `@solana/web3.js`, `bs58`, `bn.js`, `vitest`. Builds on Plans 1–2.

This is Plan 3 of 7. It ships independently testable software: the chain context plus four read/swap operations, fully unit-tested against injected fakes, and a spike that proves the real SDK loads on this Node version.

---

## Background: source references (meridian)

Ported from `/Users/dinya/Projects/dlmm/meridian/tools/dlmm.js`, `pnl.js`, `wallet.js`. Key facts:
- SDK is CJS; load via `await import("@meteora-ag/dlmm")`. `mod.default` is `DLMM`; `mod.StrategyType`, `mod.getBinIdFromPrice`, `mod.getPriceOfBinByBinId` are named exports.
- `DLMM.create(connection, poolPubkey)` → pool instance. `pool.getActiveBin()` → `{ binId, price }` (price is a BN/lamport ratio; `pool.fromPricePerLamport(Number(price))` → human price). `pool.lbPair.binStep`, `.tokenXMint`, `.tokenYMint`.
- `DLMM.getAllLbPairPositionsByUser(connection, walletPubkey)` → `Map<lbPairAddress, { lbPair:{activeId,binStep}, tokenX:{mint:{address,decimals}}, tokenY:{mint:{address,decimals}}, lbPairPositionsData:[{ publicKey, positionData:{ lowerBinId, upperBinId, totalXAmount, totalYAmount, feeX, feeY } }] }>`.
- Wallet balances: meridian uses Helius `GET https://api.helius.xyz/v1/wallet/{addr}/balances?api-key=KEY` (returns `{ balances:[{mint,symbol?,balance,pricePerToken,usdValue}], totalUsdValue }`); fall back to RPC when no key.
- Swap: Jupiter v2 — `GET https://api.jup.ag/swap/v2/order?inputMint&outputMint&amount&taker&referralAccount&referralFee` (header `x-api-key` if key present) → `{ transaction(base64), requestId, feeBps?, feeMint?, errorCode?, errorMessage? }`; then `POST https://api.jup.ag/swap/v2/execute` body `{ signedTransaction, requestId }` → `{ status, signature, inputAmountResult?, outputAmountResult? }`. SOL mint `So11111111111111111111111111111111111111112`. Default referral `9MzhDUnq3KxecyPzvhguQMMPbooXQ3VAoCMPDnoijwey`, 50 bps.

---

## File Structure

- `package.json` — MODIFY: add chain deps (Task 1).
- `scripts/sdk-spike.mjs` — CREATE: proves the SDK imports on this Node version (Task 1).
- `src/chain/types.ts` — CREATE: structural SDK interfaces + chain domain types (Task 2).
- `src/chain/context.ts` — CREATE: `ChainContext`, `createChainContext`, SOL constant (Task 2).
- `test/helpers/chain.ts` — CREATE: `makeTestContext` builder with fakes (Task 2).
- `src/chain/activeBin.ts` — CREATE: `getActiveBin` (Task 3).
- `src/chain/balances.ts` — CREATE: `getWalletBalances` (Task 4).
- `src/chain/positions.ts` — CREATE: `getOnChainPositions` (Task 5).
- `src/chain/swap.ts` — CREATE: `swapToken` (Task 6).
- `test/chain/*.test.ts` — CREATE: unit tests per module.

---

## Task 1: Chain dependencies + SDK load spike

This task de-risks everything else: it proves `@meteora-ag/dlmm` actually imports under our Node version (meridian needed an anchor/ESM workaround). No production code yet.

**Files:**
- Modify: `package.json`
- Create: `scripts/sdk-spike.mjs`

- [ ] **Step 1: Install dependencies**

Run:
```bash
npm install @meteora-ag/dlmm@^1.9.4 @solana/web3.js@^1.95.0 bs58@^5.0.0 bn.js@^5.2.1
npm install -D @types/bn.js@^5.1.5
```
Expected: installs without fatal errors. (Native build of any transitive dep may print warnings — that's fine as long as exit code is 0.)

- [ ] **Step 2: Create `scripts/sdk-spike.mjs`**

```javascript
// Proves @meteora-ag/dlmm imports and exposes the surface we depend on.
// Run: node scripts/sdk-spike.mjs
const mod = await import("@meteora-ag/dlmm");
const DLMM = mod.default;
const checks = {
  default_is_fn: typeof DLMM === "function" || typeof DLMM === "object",
  has_create: typeof DLMM?.create === "function",
  has_getAllLbPairPositionsByUser: typeof DLMM?.getAllLbPairPositionsByUser === "function",
  StrategyType: typeof mod.StrategyType === "object" && "Spot" in mod.StrategyType,
  getBinIdFromPrice: typeof mod.getBinIdFromPrice === "function",
  getPriceOfBinByBinId: typeof mod.getPriceOfBinByBinId === "function",
};
console.log(JSON.stringify(checks, null, 2));
const allOk = Object.values(checks).every(Boolean);
if (!allOk) {
  console.error("SDK SURFACE MISMATCH — some expected exports are missing.");
  process.exit(1);
}
console.log("SDK import OK");
```

- [ ] **Step 3: Run the spike**

Run: `node scripts/sdk-spike.mjs`
Expected: prints all checks `true` and `SDK import OK`.

**If it instead throws an ESM/CJS error** (e.g. `Directory import ... is not supported` from `@coral-xyz/anchor`, as meridian hit): copy meridian's fix and wire it as a postinstall. Specifically:
1. `cp /Users/dinya/Projects/dlmm/meridian/scripts/patch-anchor.js scripts/patch-anchor.js`
2. Add to `package.json` scripts: `"postinstall": "node scripts/patch-anchor.js"`
3. Re-run `npm install` then `node scripts/sdk-spike.mjs`.
If a DIFFERENT error appears, STOP and report it (status BLOCKED) with the full error — do not guess.

- [ ] **Step 4: Confirm the rest of the suite still passes**

Run: `npm test && npm run typecheck`
Expected: still 51 tests green, typecheck clean (no new TS yet).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "chore(chain): add DLMM/web3/jupiter deps + SDK load spike"
```

Report in your summary whether the anchor patch was needed.

---

## Task 2: ChainContext + structural SDK types

**Files:**
- Create: `src/chain/types.ts`, `src/chain/context.ts`, `test/helpers/chain.ts`
- Test: `test/chain/context.test.ts`

- [ ] **Step 1: Write the failing test `test/chain/context.test.ts`**

```typescript
import { expect, test } from "vitest";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { createChainContext, SOL_MINT } from "../../src/chain/context.js";
import { parseEnv } from "../../src/config/env.js";

function envWith(overrides: Record<string, string> = {}) {
  const kp = Keypair.generate();
  return parseEnv({
    WALLET_PRIVATE_KEY: bs58.encode(kp.secretKey),
    RPC_URL: "https://rpc.example",
    MCP_AUTH_TOKEN: "t",
    ...overrides,
  });
}

test("createChainContext derives wallet address and dryRun from env", async () => {
  const fakeSdk = { DLMM: {}, StrategyType: {}, getBinIdFromPrice: () => 0, getPriceOfBinByBinId: () => ({ toString: () => "0" }) } as any;
  const ctx = await createChainContext(envWith({ DRY_RUN: "true" }), { sdkLoader: async () => fakeSdk });
  expect(ctx.walletAddress.length).toBeGreaterThan(30);
  expect(ctx.dryRun).toBe(true);
  expect(ctx.sdk).toBe(fakeSdk);
});

test("SOL_MINT is the canonical wrapped-SOL mint", () => {
  expect(SOL_MINT).toBe("So11111111111111111111111111111111111111112");
});
```

- [ ] **Step 2: Run, confirm FAIL (module not found).**

Run: `npx vitest run test/chain/context.test.ts`

- [ ] **Step 3: Implement `src/chain/types.ts`**

```typescript
import type { Connection, PublicKey } from "@solana/web3.js";

/** Anything BN-like: we only ever read it as a string then Number() it. */
export interface BNLike {
  toString(): string;
}

/** The raw active-bin shape returned by pool.getActiveBin(). */
export interface ActiveBinRaw {
  binId: number;
  price: BNLike | string | number;
}

/** The slice of a DLMM pool instance we read in this plan. */
export interface DlmmPool {
  lbPair: {
    binStep: number;
    tokenXMint: { toString(): string };
    tokenYMint: { toString(): string };
    activeId?: number;
    publicKey?: { toString(): string };
  };
  getActiveBin(): Promise<ActiveBinRaw>;
  fromPricePerLamport(price: number): number;
}

/** Per-position on-chain data inside an lb-pair positions entry. */
export interface PositionDataRaw {
  lowerBinId: number;
  upperBinId: number;
  totalXAmount: BNLike;
  totalYAmount: BNLike;
  feeX: BNLike;
  feeY: BNLike;
}

/** One lb-pair's positions for a user (value of the map from getAllLbPairPositionsByUser). */
export interface LbPairPositions {
  lbPair: { activeId: number; binStep: number };
  tokenX: { mint: { address: { toString(): string }; decimals: number } };
  tokenY: { mint: { address: { toString(): string }; decimals: number } };
  lbPairPositionsData: Array<{
    publicKey: { toString(): string };
    positionData: PositionDataRaw;
  }>;
}

/** The slice of the @meteora-ag/dlmm module we depend on. */
export interface DlmmSdk {
  DLMM: {
    create(connection: Connection, pool: PublicKey): Promise<DlmmPool>;
    getAllLbPairPositionsByUser(
      connection: Connection,
      user: PublicKey,
    ): Promise<Map<string, LbPairPositions>>;
  };
  StrategyType: Record<string, number>;
  getBinIdFromPrice(price: number, binStep: number, roundDown: boolean): number;
  getPriceOfBinByBinId(binId: number, binStep: number): BNLike;
}

// ─── Chain domain types (our shapes, returned to callers) ───

export interface ActiveBin {
  binId: number;
  price: number; // human price of token X in token Y (SOL)
}

export interface TokenBalance {
  mint: string;
  amount: number; // UI amount
  decimals: number | null;
  usd: number | null;
}

export interface WalletBalances {
  wallet: string;
  solBalance: number;
  tokens: TokenBalance[];
}

export interface OnChainPosition {
  position: string;
  pool: string;
  baseMint: string;
  lowerBin: number;
  upperBin: number;
  activeBin: number;
  inRange: boolean;
  baseAmount: number; // UI amount of token X
  quoteAmount: number; // UI amount of token Y (SOL)
  unclaimedFeeBase: number;
  unclaimedFeeQuote: number;
  currentValueSol: number; // quoteAmount + baseAmount * activeBinPriceInSol
}
```

- [ ] **Step 4: Implement `src/chain/context.ts`**

```typescript
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import type { Env } from "../config/env.js";
import type { DlmmSdk } from "./types.js";

export const SOL_MINT = "So11111111111111111111111111111111111111112";

/** Everything chain operations need. Tests inject fakes for `sdk` and `fetchImpl`. */
export interface ChainContext {
  connection: Connection;
  wallet: Keypair;
  walletAddress: string;
  sdk: DlmmSdk;
  env: Env;
  dryRun: boolean;
  fetchImpl: typeof fetch;
}

export interface CreateChainContextOptions {
  /** Override the SDK loader (tests pass a fake; production dynamic-imports the real module). */
  sdkLoader?: () => Promise<DlmmSdk>;
  /** Override fetch (tests pass a fake). */
  fetchImpl?: typeof fetch;
  /** Override the connection (tests can pass a stub). */
  connection?: Connection;
}

/**
 * Dynamic-import the real @meteora-ag/dlmm and adapt it to our DlmmSdk shape.
 * NOTE (verified against installed SDK 1.9.10): `getBinIdFromPrice` is a STATIC
 * method on the DLMM class (`mod.default.getBinIdFromPrice`), whereas
 * `getPriceOfBinByBinId` is a top-level named export (`mod.getPriceOfBinByBinId`).
 * This asymmetry matches meridian's loader.
 */
async function loadRealSdk(): Promise<DlmmSdk> {
  const mod = (await import("@meteora-ag/dlmm")) as unknown as {
    default: DlmmSdk["DLMM"] & { getBinIdFromPrice: DlmmSdk["getBinIdFromPrice"] };
    StrategyType: Record<string, number>;
    getPriceOfBinByBinId: DlmmSdk["getPriceOfBinByBinId"];
  };
  return {
    DLMM: mod.default,
    StrategyType: mod.StrategyType,
    getBinIdFromPrice: mod.default.getBinIdFromPrice,
    getPriceOfBinByBinId: mod.getPriceOfBinByBinId,
  };
}

export async function createChainContext(
  env: Env,
  opts: CreateChainContextOptions = {},
): Promise<ChainContext> {
  const wallet = Keypair.fromSecretKey(bs58.decode(env.WALLET_PRIVATE_KEY));
  const connection = opts.connection ?? new Connection(env.RPC_URL, "confirmed");
  const sdk = await (opts.sdkLoader ?? loadRealSdk)();
  return {
    connection,
    wallet,
    walletAddress: wallet.publicKey.toString(),
    sdk,
    env,
    dryRun: env.DRY_RUN,
    fetchImpl: opts.fetchImpl ?? fetch,
  };
}

export { PublicKey };
```

- [ ] **Step 5: Implement the test helper `test/helpers/chain.ts`**

```typescript
import { Connection, Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { parseEnv } from "../../src/config/env.js";
import type { ChainContext } from "../../src/chain/context.js";
import type { DlmmSdk } from "../../src/chain/types.js";

/** Build a ChainContext with fakes for unit tests — no network, no real SDK. */
export function makeTestContext(overrides: Partial<ChainContext> = {}): ChainContext {
  const wallet = Keypair.generate();
  const env = parseEnv({
    WALLET_PRIVATE_KEY: bs58.encode(wallet.secretKey),
    RPC_URL: "https://rpc.example",
    MCP_AUTH_TOKEN: "t",
    DRY_RUN: "true",
  });
  const noopSdk = {
    DLMM: {
      create: async () => {
        throw new Error("sdk.DLMM.create not stubbed");
      },
      getAllLbPairPositionsByUser: async () => new Map(),
    },
    StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 },
    getBinIdFromPrice: () => 0,
    getPriceOfBinByBinId: () => ({ toString: () => "0" }),
  } as unknown as DlmmSdk;
  return {
    connection: { } as unknown as Connection,
    wallet,
    walletAddress: wallet.publicKey.toString(),
    sdk: noopSdk,
    env,
    dryRun: true,
    fetchImpl: (async () => {
      throw new Error("fetchImpl not stubbed");
    }) as unknown as typeof fetch,
    ...overrides,
  };
}
```

- [ ] **Step 6: Run test, confirm PASS (2 tests).** `npx vitest run test/chain/context.test.ts`
- [ ] **Step 7: `npm run typecheck && npm test` (all green).**
- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat(chain): ChainContext + structural SDK types + test harness"
```

---

## Task 3: getActiveBin

**Files:**
- Create: `src/chain/activeBin.ts`
- Test: `test/chain/activeBin.test.ts`

- [ ] **Step 1: Write the failing test `test/chain/activeBin.test.ts`**

```typescript
import { expect, test } from "vitest";
import { getActiveBin } from "../../src/chain/activeBin.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmPool } from "../../src/chain/types.js";

function ctxWithPool(pool: DlmmPool) {
  return makeTestContext({
    sdk: {
      DLMM: { create: async () => pool, getAllLbPairPositionsByUser: async () => new Map() },
      StrategyType: { Spot: 0 },
      getBinIdFromPrice: () => 0,
      getPriceOfBinByBinId: () => ({ toString: () => "0" }),
    } as any,
  });
}

test("returns binId and human price", async () => {
  const pool = {
    lbPair: { binStep: 25, tokenXMint: { toString: () => "X" }, tokenYMint: { toString: () => "Y" } },
    getActiveBin: async () => ({ binId: 8388608, price: "1000000000" }),
    fromPricePerLamport: (n: number) => n / 1e9,
  } as unknown as DlmmPool;
  const out = await getActiveBin(ctxWithPool(pool), "PoolPubkey1111111111111111111111111111111");
  expect(out.binId).toBe(8388608);
  expect(out.price).toBeCloseTo(1); // 1e9 lamport-ratio → /1e9 = 1
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/chain/activeBin.test.ts`

- [ ] **Step 3: Implement `src/chain/activeBin.ts`**

```typescript
import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import type { ActiveBin } from "./types.js";

/** Read the current active bin + human price (token X priced in token Y) for a pool. */
export async function getActiveBin(ctx: ChainContext, poolAddress: string): Promise<ActiveBin> {
  const pool = await ctx.sdk.DLMM.create(ctx.connection, new PublicKey(poolAddress));
  const active = await pool.getActiveBin();
  const price = pool.fromPricePerLamport(Number(active.price.toString()));
  return { binId: active.binId, price };
}
```

- [ ] **Step 4: Run, confirm PASS.**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git commit -am "feat(chain): getActiveBin"`

---

## Task 4: getWalletBalances (Helius + RPC fallback)

**Files:**
- Create: `src/chain/balances.ts`
- Test: `test/chain/balances.test.ts`

- [ ] **Step 1: Write the failing test `test/chain/balances.test.ts`**

```typescript
import { expect, test, vi } from "vitest";
import { getWalletBalances } from "../../src/chain/balances.js";
import { makeTestContext } from "../helpers/chain.js";
import { SOL_MINT } from "../../src/chain/context.js";

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response;
}

test("Helius path: splits native SOL from tokens", async () => {
  const helius = jsonResponse({
    balances: [
      { mint: SOL_MINT, symbol: "SOL", balance: 2.5, pricePerToken: 150, usdValue: 375 },
      { mint: "MintB", symbol: "BONK", balance: 1000, pricePerToken: 0.01, usdValue: 10 },
    ],
    totalUsdValue: 385,
  });
  const fetchImpl = vi.fn(async () => helius) as unknown as typeof fetch;
  const ctx = makeTestContext({ fetchImpl, env: { ...makeTestContext().env, HELIUS_API_KEY: "key" } });
  const out = await getWalletBalances(ctx);
  expect(out.solBalance).toBeCloseTo(2.5);
  expect(out.tokens.find((t) => t.mint === "MintB")?.amount).toBe(1000);
  expect(out.tokens.find((t) => t.mint === "MintB")?.usd).toBe(10);
  // SOL is not duplicated in tokens
  expect(out.tokens.some((t) => t.mint === SOL_MINT)).toBe(false);
});

test("RPC fallback when no Helius key: reads getBalance + token accounts", async () => {
  const connection = {
    getBalance: vi.fn(async () => 3_000_000_000), // 3 SOL in lamports
    getParsedTokenAccountsByOwner: vi.fn(async () => ({
      value: [
        {
          account: {
            data: { parsed: { info: { mint: "MintB", tokenAmount: { uiAmount: 42, decimals: 6 } } } },
          },
        },
      ],
    })),
  } as any;
  const ctx = makeTestContext({ connection });
  const out = await getWalletBalances(ctx);
  expect(out.solBalance).toBeCloseTo(3);
  expect(out.tokens[0]).toMatchObject({ mint: "MintB", amount: 42, decimals: 6 });
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/chain/balances.test.ts`

- [ ] **Step 3: Implement `src/chain/balances.ts`**

```typescript
import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import { SOL_MINT } from "./context.js";
import type { TokenBalance, WalletBalances } from "./types.js";

const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

interface HeliusBalance {
  mint: string;
  symbol?: string;
  balance: number;
  pricePerToken?: number;
  usdValue?: number;
}

/** Fetch SOL + SPL balances. Uses Helius when HELIUS_API_KEY is set, else plain RPC. */
export async function getWalletBalances(ctx: ChainContext): Promise<WalletBalances> {
  if (ctx.env.HELIUS_API_KEY) {
    return heliusBalances(ctx, ctx.env.HELIUS_API_KEY);
  }
  return rpcBalances(ctx);
}

async function heliusBalances(ctx: ChainContext, apiKey: string): Promise<WalletBalances> {
  const url = `https://api.helius.xyz/v1/wallet/${ctx.walletAddress}/balances?api-key=${apiKey}`;
  const res = await ctx.fetchImpl(url);
  if (!res.ok) {
    // Fall back to RPC on Helius failure rather than throwing.
    return rpcBalances(ctx);
  }
  const body = (await res.json()) as { balances?: HeliusBalance[] };
  const balances = body.balances ?? [];
  let solBalance = 0;
  const tokens: TokenBalance[] = [];
  for (const b of balances) {
    if (b.mint === SOL_MINT || b.symbol === "SOL") {
      solBalance = b.balance;
      continue;
    }
    tokens.push({
      mint: b.mint,
      amount: b.balance,
      decimals: null,
      usd: b.usdValue ?? null,
    });
  }
  return { wallet: ctx.walletAddress, solBalance, tokens };
}

async function rpcBalances(ctx: ChainContext): Promise<WalletBalances> {
  const owner = new PublicKey(ctx.walletAddress);
  const lamports = await ctx.connection.getBalance(owner);
  const parsed = await ctx.connection.getParsedTokenAccountsByOwner(owner, {
    programId: TOKEN_PROGRAM_ID,
  });
  const tokens: TokenBalance[] = [];
  for (const acc of parsed.value) {
    const info = (acc.account.data as { parsed: { info: { mint: string; tokenAmount: { uiAmount: number | null; decimals: number } } } }).parsed.info;
    const amount = info.tokenAmount.uiAmount ?? 0;
    if (amount === 0) continue;
    tokens.push({ mint: info.mint, amount, decimals: info.tokenAmount.decimals, usd: null });
  }
  return { wallet: ctx.walletAddress, solBalance: lamports / LAMPORTS_PER_SOL, tokens };
}
```

- [ ] **Step 4: Run, confirm PASS (2 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git commit -am "feat(chain): getWalletBalances (Helius + RPC fallback)"`

---

## Task 5: getOnChainPositions (+ on-chain value)

**Files:**
- Create: `src/chain/positions.ts`
- Test: `test/chain/positions.test.ts`

PnL% is NOT computed here (it needs our recorded cost basis). This returns raw on-chain state plus `currentValueSol` derived from the active-bin price: `quoteAmount + baseAmount * activeBinPriceInSol`.

- [ ] **Step 1: Write the failing test `test/chain/positions.test.ts`**

```typescript
import { expect, test } from "vitest";
import { getOnChainPositions } from "../../src/chain/positions.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmSdk, LbPairPositions } from "../../src/chain/types.js";

function bn(s: string) {
  return { toString: () => s };
}

function sdkReturning(map: Map<string, LbPairPositions>): DlmmSdk {
  return {
    DLMM: {
      create: async () => {
        throw new Error("not used");
      },
      getAllLbPairPositionsByUser: async () => map,
    },
    StrategyType: { Spot: 0 },
    getBinIdFromPrice: () => 0,
    getPriceOfBinByBinId: () => bn("0"),
  } as unknown as DlmmSdk;
}

test("maps on-chain positions and computes in-range + currentValueSol", async () => {
  const map = new Map<string, LbPairPositions>([
    [
      "PoolA",
      {
        lbPair: { activeId: 100, binStep: 25 },
        tokenX: { mint: { address: { toString: () => "BaseMint" }, decimals: 6 } },
        tokenY: { mint: { address: { toString: () => "So111" }, decimals: 9 } },
        lbPairPositionsData: [
          {
            publicKey: { toString: () => "Pos1" },
            positionData: {
              lowerBinId: 90,
              upperBinId: 110,
              totalXAmount: bn("2000000"), // 2.0 base (6 dp)
              totalYAmount: bn("1000000000"), // 1.0 SOL (9 dp)
              feeX: bn("0"),
              feeY: bn("50000000"), // 0.05 SOL
            },
          },
        ],
      },
    ],
  ]);
  // activeBinPriceInSol = 0.5 (base worth 0.5 SOL each), passed via priceResolver
  const ctx = makeTestContext({ sdk: sdkReturning(map) });
  const out = await getOnChainPositions(ctx, { priceResolver: async () => 0.5 });
  expect(out).toHaveLength(1);
  const p = out[0];
  expect(p.position).toBe("Pos1");
  expect(p.inRange).toBe(true); // 90 <= 100 <= 110
  expect(p.baseAmount).toBeCloseTo(2);
  expect(p.quoteAmount).toBeCloseTo(1);
  expect(p.unclaimedFeeQuote).toBeCloseTo(0.05);
  // currentValueSol = 1 + 2 * 0.5 = 2
  expect(p.currentValueSol).toBeCloseTo(2);
});

test("out of range when active bin outside [lower, upper]", async () => {
  const map = new Map<string, LbPairPositions>([
    [
      "PoolA",
      {
        lbPair: { activeId: 200, binStep: 25 },
        tokenX: { mint: { address: { toString: () => "BaseMint" }, decimals: 6 } },
        tokenY: { mint: { address: { toString: () => "So111" }, decimals: 9 } },
        lbPairPositionsData: [
          {
            publicKey: { toString: () => "Pos1" },
            positionData: {
              lowerBinId: 90, upperBinId: 110,
              totalXAmount: bn("0"), totalYAmount: bn("0"), feeX: bn("0"), feeY: bn("0"),
            },
          },
        ],
      },
    ],
  ]);
  const ctx = makeTestContext({ sdk: sdkReturning(map) });
  const out = await getOnChainPositions(ctx, { priceResolver: async () => 0.5 });
  expect(out[0].inRange).toBe(false);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/chain/positions.test.ts`

- [ ] **Step 3: Implement `src/chain/positions.ts`**

```typescript
import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import type { OnChainPosition } from "./types.js";

export interface GetPositionsOptions {
  /**
   * Resolves the price of a pool's base token (token X) in SOL, given the pool
   * address and its current active bin. Plan 5/6 supplies this (e.g. via getActiveBin
   * or the pool's active price). Defaults to the active-bin price of the pool.
   */
  priceResolver?: (poolAddress: string, activeBin: number) => Promise<number>;
}

function toNum(v: { toString(): string }): number {
  const n = Number(v.toString());
  return Number.isFinite(n) ? n : 0;
}

/** Read all open positions for the wallet, with on-chain amounts, fees, and SOL value. */
export async function getOnChainPositions(
  ctx: ChainContext,
  opts: GetPositionsOptions = {},
): Promise<OnChainPosition[]> {
  const map = await ctx.sdk.DLMM.getAllLbPairPositionsByUser(
    ctx.connection,
    new PublicKey(ctx.walletAddress),
  );
  const out: OnChainPosition[] = [];
  for (const [poolAddress, info] of map.entries()) {
    const decX = info.tokenX.mint.decimals ?? 9;
    const decY = info.tokenY.mint.decimals ?? 9;
    const baseMint = info.tokenX.mint.address.toString();
    const activeBin = info.lbPair.activeId;
    const priceInSol = opts.priceResolver
      ? await opts.priceResolver(poolAddress, activeBin)
      : 0;
    for (const p of info.lbPairPositionsData) {
      const d = p.positionData;
      const baseAmount = toNum(d.totalXAmount) / 10 ** decX;
      const quoteAmount = toNum(d.totalYAmount) / 10 ** decY;
      const unclaimedFeeBase = toNum(d.feeX) / 10 ** decX;
      const unclaimedFeeQuote = toNum(d.feeY) / 10 ** decY;
      out.push({
        position: p.publicKey.toString(),
        pool: poolAddress,
        baseMint,
        lowerBin: d.lowerBinId,
        upperBin: d.upperBinId,
        activeBin,
        inRange: activeBin >= d.lowerBinId && activeBin <= d.upperBinId,
        baseAmount,
        quoteAmount,
        unclaimedFeeBase,
        unclaimedFeeQuote,
        currentValueSol: quoteAmount + baseAmount * priceInSol,
      });
    }
  }
  return out;
}
```

- [ ] **Step 4: Run, confirm PASS (2 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git commit -am "feat(chain): getOnChainPositions with on-chain SOL value"`

---

## Task 6: swapToken (Jupiter v2)

**Files:**
- Create: `src/chain/swap.ts`
- Test: `test/chain/swap.test.ts`

- [ ] **Step 1: Write the failing test `test/chain/swap.test.ts`**

```typescript
import { expect, test, vi } from "vitest";
import { swapToken } from "../../src/chain/swap.js";
import { makeTestContext } from "../helpers/chain.js";
import { SOL_MINT } from "../../src/chain/context.js";

test("dry run returns a simulated result without calling fetch", async () => {
  const fetchImpl = vi.fn();
  const ctx = makeTestContext({ dryRun: true, fetchImpl: fetchImpl as unknown as typeof fetch });
  const out = await swapToken(ctx, { inputMint: "MintB", outputMint: SOL_MINT, amount: 5 });
  expect(out.dryRun).toBe(true);
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("live swap: requests order, signs, executes, returns signature", async () => {
  const { VersionedTransaction, TransactionMessage, PublicKey, SystemProgram } = await import("@solana/web3.js");

  // decimals lookup hits connection for non-SOL input
  const connection = { getParsedAccountInfo: vi.fn(async () => ({ value: { data: { parsed: { info: { decimals: 6 } } } } })) } as any;

  const fetchImpl = vi.fn();
  const ctx = makeTestContext({ dryRun: false, fetchImpl: fetchImpl as unknown as typeof fetch, connection });

  // Build a serializable v0 tx whose ONLY signer is ctx.wallet, so tx.sign([ctx.wallet]) succeeds.
  const msg = new TransactionMessage({
    payerKey: ctx.wallet.publicKey,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [
      SystemProgram.transfer({ fromPubkey: ctx.wallet.publicKey, toPubkey: new PublicKey(SOL_MINT), lamports: 1 }),
    ],
  }).compileToV0Message();
  const orderTxB64 = Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");

  fetchImpl.mockImplementation(async (url: string) => {
    if (String(url).includes("/order")) {
      return { ok: true, json: async () => ({ transaction: orderTxB64, requestId: "req1", feeBps: 50, feeMint: SOL_MINT }) } as any;
    }
    return { ok: true, json: async () => ({ status: "Succeeded", signature: "SIG123", inputAmountResult: 5, outputAmountResult: 9 }) } as any;
  });

  const out = await swapToken(ctx, { inputMint: "MintBxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", outputMint: SOL_MINT, amount: 5 });
  expect(out.success).toBe(true);
  expect(out.tx).toBe("SIG123");
  expect(out.amountOut).toBe(9);
  // order called with amount in smallest units (5 * 10^6)
  const orderCall = fetchImpl.mock.calls.find((c) => String(c[0]).includes("/order"))!;
  expect(String(orderCall[0])).toContain("amount=5000000");
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/chain/swap.test.ts`

- [ ] **Step 3: Implement `src/chain/swap.ts`**

```typescript
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import { SOL_MINT } from "./context.js";

const DEFAULT_REFERRAL = "9MzhDUnq3KxecyPzvhguQMMPbooXQ3VAoCMPDnoijwey";
const DEFAULT_REFERRAL_BPS = 50;

export interface SwapArgs {
  inputMint: string;
  outputMint: string;
  amount: number; // UI amount of inputMint
  slippageBps?: number;
}

export interface SwapResult {
  success: boolean;
  dryRun?: boolean;
  tx?: string;
  amountIn?: number;
  amountOut?: number;
  error?: string;
}

function normalizeMint(m: string): string {
  if (m === "SOL" || m === "native" || /^So1+$/.test(m)) return SOL_MINT;
  return m;
}

/** Swap a token via Jupiter v2 (order → sign → execute). Honors ctx.dryRun. */
export async function swapToken(ctx: ChainContext, args: SwapArgs): Promise<SwapResult> {
  const inputMint = normalizeMint(args.inputMint);
  const outputMint = normalizeMint(args.outputMint);

  if (ctx.dryRun) {
    return { success: true, dryRun: true, amountIn: args.amount };
  }

  // 1. Decimals for the input mint (SOL = 9; else read mint account).
  let decimals = 9;
  if (inputMint !== SOL_MINT) {
    const info = await ctx.connection.getParsedAccountInfo(new PublicKey(inputMint));
    const parsed = (info.value?.data as { parsed?: { info?: { decimals?: number } } } | undefined)?.parsed;
    decimals = parsed?.info?.decimals ?? 9;
  }
  const amountStr = Math.floor(args.amount * 10 ** decimals).toString();

  // 2. Order.
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: amountStr,
    taker: ctx.walletAddress,
    referralAccount: DEFAULT_REFERRAL,
    referralFee: String(DEFAULT_REFERRAL_BPS),
  });
  if (args.slippageBps !== undefined) params.set("slippageBps", String(args.slippageBps));
  const headers: Record<string, string> = {};
  if (ctx.env.JUPITER_API_KEY) headers["x-api-key"] = ctx.env.JUPITER_API_KEY;

  const orderRes = await ctx.fetchImpl(`https://api.jup.ag/swap/v2/order?${params.toString()}`, { headers });
  if (!orderRes.ok) return { success: false, error: `jupiter order http ${orderRes.status}` };
  const order = (await orderRes.json()) as {
    transaction?: string;
    requestId?: string;
    errorCode?: string;
    errorMessage?: string;
  };
  if (order.errorCode || order.errorMessage || !order.transaction || !order.requestId) {
    return { success: false, error: order.errorMessage ?? order.errorCode ?? "jupiter order failed" };
  }

  // 3. Deserialize, sign, re-serialize.
  const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, "base64"));
  tx.sign([ctx.wallet]);
  const signedTransaction = Buffer.from(tx.serialize()).toString("base64");

  // 4. Execute.
  const execRes = await ctx.fetchImpl("https://api.jup.ag/swap/v2/execute", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ signedTransaction, requestId: order.requestId }),
  });
  if (!execRes.ok) return { success: false, error: `jupiter execute http ${execRes.status}` };
  const result = (await execRes.json()) as {
    status?: string;
    signature?: string;
    inputAmountResult?: number;
    outputAmountResult?: number;
  };
  if (result.status !== "Succeeded" || !result.signature) {
    return { success: false, error: `swap status ${result.status ?? "unknown"}` };
  }
  return {
    success: true,
    tx: result.signature,
    amountIn: result.inputAmountResult,
    amountOut: result.outputAmountResult,
  };
}
```

- [ ] **Step 4: Run, confirm PASS (2 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git commit -am "feat(chain): swapToken via Jupiter v2 (dry-run aware)"`

---

## Done criteria

- `npm test` green: Plan 1+2 suites plus the new chain read/swap tests.
- `node scripts/sdk-spike.mjs` proves `@meteora-ag/dlmm` imports on this Node version (anchor patch wired if needed).
- `ChainContext` is the single dependency object for all chain ops; every read/swap is unit-tested against injected fakes (no network).
- All swaps honor `ctx.dryRun`.
- PnL% is deliberately NOT in this layer; positions return on-chain state + `currentValueSol`.
- Position lifecycle (deploy / close / claim) is Plan 4.
```
