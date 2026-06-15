# Maximus Chain Layer — Position Lifecycle (Plan 4)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the money-moving position lifecycle on top of Plan 3's chain layer: `claimFees`, `closePosition` (+ base→SOL auto-swap), and `deployPosition` (standard + wide-range chunked paths, with a bin-array preflight that refuses deploys requiring non-refundable bin-array rent). Every signing path is guarded by `ctx.dryRun` and routes through an injectable `ctx.sendTx` so it is unit-testable without touching a real wallet or RPC.

**Architecture:** Extends `ChainContext` with `sendTx` (defaults to `sendAndConfirmTransaction`, injected as a fake in tests) and extends the structural `DlmmSdk`/`DlmmPool` types with the lifecycle methods. Three operation modules (`claim.ts`, `close.ts`, `deploy.ts`) plus a shared helpers module. Each operation: (1) if `ctx.dryRun`, do only read-only work + return a simulated result; (2) otherwise build the SDK transaction(s), send via `ctx.sendTx`, return signatures. Amounts convert to `BN` lamports; the new position is a generated `Keypair` that co-signs the deploy.

**Tech Stack:** TypeScript, Node ESM, `@meteora-ag/dlmm` (1.9.10), `@solana/web3.js`, `bn.js`, `vitest`. Builds on Plans 1–3.

This is Plan 4 of 7. It ships independently testable software: three lifecycle operations fully unit-tested against injected fakes, with dry-run and error paths covered. Wiring into the guardian/MCP comes in Plans 6–7.

---

## Background: source references (meridian `tools/dlmm.js`)

- **Deploy (standard ≤69 bins):** `pool.initializePositionAndAddLiquidityByStrategy({ positionPubKey, user, totalXAmount: BN, totalYAmount: BN, strategy: { minBinId, maxBinId, strategyType }, slippage: 1000 })` → `Transaction`; signers `[wallet, newPosition]`.
- **Deploy (wide >69 bins):** `pool.createExtendedEmptyPosition(minBinId, maxBinId, newPosition.publicKey, wallet.publicKey)` → `Transaction|Transaction[]` (position signs the FIRST tx only); then `pool.addLiquidityByStrategyChunkable({ positionPubKey, user, totalXAmount, totalYAmount, strategy:{minBinId,maxBinId,strategyType}, slippage: 10 })` → `Transaction[]` (signer `[wallet]`).
- **Bin-array preflight:** `getBinArrayIndexesCoverage(lowerBN, upperBN)` + `getBinArrayKeysCoverage(lowerBN, upperBN, poolPubkey, programId)` → `PublicKey[]`; `connection.getMultipleAccountsInfo(keys)`; any `null` account = missing bin array = ~`BIN_ARRAY_FEE` (≈0.071) SOL non-refundable rent → throw before deploying. DLMM program id `LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo`.
- **Close:** `const pd = await pool.getPosition(posPubkey)`; `pool.claimSwapFee({ owner, position: pd })`; liquidity check via `pd.positionData.positionBinData[].positionLiquidity > 0`; if liquidity `pool.removeLiquidity({ user, position: posPubkey, fromBinId, toBinId, bps: new BN(10000), shouldClaimAndClose: true })` else `pool.closePosition({ owner, position: { publicKey: posPubkey } })`. Then auto-swap base→SOL when the base balance is worth swapping.
- **Claim:** `pool.claimSwapFee({ owner, position: await pool.getPosition(posPubkey) })` → `Transaction[]` (empty when no fees).
- **Strategy map:** `{ spot: StrategyType.Spot, curve: StrategyType.Curve, bid_ask: StrategyType.BidAsk }`.
- Amounts: `new BN(Math.floor(amountSol * 1e9))` for SOL (token Y); token X uses its on-chain decimals.

We deliberately simplify vs meridian: no Agent-Meridian relay paths; bin range is taken directly as `binsBelow`/`binsAbove` around the active bin (not price targets); the caller supplies `poolAddress` for close/claim (no on-chain position scan).

---

## File Structure

- `src/chain/types.ts` — MODIFY: extend `DlmmPool` with lifecycle methods; extend `DlmmSdk` with bin-array coverage fns + `BIN_ARRAY_FEE`; add lifecycle param/result types.
- `src/chain/context.ts` — MODIFY: add `sendTx` to `ChainContext` + `CreateChainContextOptions`, default to `sendAndConfirmTransaction`; extend `loadRealSdk` with the new SDK fns.
- `test/helpers/chain.ts` — MODIFY: add `sendTx` + extend `noopSdk` in `makeTestContext`.
- `src/chain/lifecycleHelpers.ts` — CREATE: `solToLamports`, `tokenToLamports`, `assertBinArraysExist`, `DLMM_PROGRAM_ID`, `strategyTypeFor`.
- `src/chain/claim.ts` — CREATE: `claimFees`.
- `src/chain/close.ts` — CREATE: `closePosition`.
- `src/chain/deploy.ts` — CREATE: `deployPosition`.
- `test/chain/{lifecycleHelpers,claim,close,deploy}.test.ts` — CREATE.

---

## Task 1: Extend chain types + ChainContext.sendTx

**Files:**
- Modify: `src/chain/types.ts`, `src/chain/context.ts`, `test/helpers/chain.ts`
- Test: `test/chain/sendTx.test.ts`

- [ ] **Step 1: Write the failing test `test/chain/sendTx.test.ts`**

```typescript
import { expect, test, vi } from "vitest";
import { makeTestContext } from "../helpers/chain.js";

test("makeTestContext exposes an injectable sendTx", async () => {
  const sendTx = vi.fn(async () => "SIG_TEST");
  const ctx = makeTestContext({ sendTx });
  const sig = await ctx.sendTx({} as any, []);
  expect(sig).toBe("SIG_TEST");
  expect(sendTx).toHaveBeenCalledTimes(1);
});

test("default makeTestContext sendTx throws until stubbed", async () => {
  const ctx = makeTestContext();
  await expect(ctx.sendTx({} as any, [])).rejects.toThrow();
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/chain/sendTx.test.ts`
(It fails to type/compile because `sendTx` isn't on `ChainContext` yet.)

- [ ] **Step 3: Extend `src/chain/types.ts`**

Change the existing web3 import line to add `Transaction`, and add a BN type import. So the top of the file becomes:
```typescript
import type { Connection, PublicKey, Transaction } from "@solana/web3.js";
import type BN from "bn.js";
```
(`import type BN from "bn.js"` gives the `BN` class as a type — `@types/bn.js` is installed.)

Add these lifecycle param types and extend the interfaces. Append after the existing `DlmmSdk` interface:

```typescript
// ─── Lifecycle SDK shapes ───

export interface PositionBinData {
  positionLiquidity: string;
}

export interface FullPositionData {
  lowerBinId: number;
  upperBinId: number;
  positionBinData: PositionBinData[];
}

export interface PositionAccount {
  publicKey: { toString(): string };
  positionData: FullPositionData;
}

export interface AddLiquidityParams {
  positionPubKey: PublicKey;
  user: PublicKey;
  totalXAmount: BN;
  totalYAmount: BN;
  strategy: { minBinId: number; maxBinId: number; strategyType: number };
  slippage: number;
}

export interface RemoveLiquidityParams {
  user: PublicKey;
  position: PublicKey;
  fromBinId: number;
  toBinId: number;
  bps: BN;
  shouldClaimAndClose: boolean;
}
```

Then extend the `DlmmPool` interface — add these members inside it (after `fromPricePerLamport`):

```typescript
  getPosition(positionPubKey: PublicKey): Promise<PositionAccount>;
  initializePositionAndAddLiquidityByStrategy(params: AddLiquidityParams): Promise<Transaction>;
  addLiquidityByStrategyChunkable(params: AddLiquidityParams): Promise<Transaction | Transaction[]>;
  createExtendedEmptyPosition(
    minBinId: number,
    maxBinId: number,
    positionPubKey: PublicKey,
    owner: PublicKey,
  ): Promise<Transaction | Transaction[]>;
  removeLiquidity(params: RemoveLiquidityParams): Promise<Transaction | Transaction[]>;
  closePosition(params: { owner: PublicKey; position: { publicKey: PublicKey } }): Promise<Transaction>;
  claimSwapFee(params: { owner: PublicKey; position: PositionAccount }): Promise<Transaction[]>;
```

Then extend the `DlmmSdk` interface — add these members (after `getPriceOfBinByBinId`):

```typescript
  getBinArrayIndexesCoverage(lower: BN, upper: BN): BN[];
  getBinArrayKeysCoverage(lower: BN, upper: BN, pool: PublicKey, programId: PublicKey): PublicKey[];
  BIN_ARRAY_FEE: number;
```

- [ ] **Step 4: Extend `src/chain/context.ts`**

Change the web3 import to add `Transaction` and `sendAndConfirmTransaction`:
```typescript
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
```

Add `sendTx` to the `ChainContext` interface (after `fetchImpl`):
```typescript
  /** Sign+send+confirm a transaction. Injected as a fake in tests. */
  sendTx: (tx: Transaction, signers: Keypair[]) => Promise<string>;
```

Add to `CreateChainContextOptions`:
```typescript
  sendTx?: (tx: Transaction, signers: Keypair[]) => Promise<string>;
```

In `loadRealSdk`, extend the cast + returned object to include the new SDK functions. The cast type becomes:
```typescript
  const mod = (await import("@meteora-ag/dlmm")) as unknown as {
    default: DlmmSdk["DLMM"] & {
      getBinIdFromPrice: DlmmSdk["getBinIdFromPrice"];
      getBinArrayIndexesCoverage: DlmmSdk["getBinArrayIndexesCoverage"];
      getBinArrayKeysCoverage: DlmmSdk["getBinArrayKeysCoverage"];
    };
    StrategyType: Record<string, number>;
    getPriceOfBinByBinId: DlmmSdk["getPriceOfBinByBinId"];
    getBinArrayIndexesCoverage: DlmmSdk["getBinArrayIndexesCoverage"];
    getBinArrayKeysCoverage: DlmmSdk["getBinArrayKeysCoverage"];
    BIN_ARRAY_FEE: number;
  };
```
And the returned object adds (sourcing the coverage fns from the named exports, falling back to the static on `default`, matching meridian which read them from the module root):
```typescript
  return {
    DLMM: mod.default,
    StrategyType: mod.StrategyType,
    getBinIdFromPrice: mod.default.getBinIdFromPrice,
    getPriceOfBinByBinId: mod.getPriceOfBinByBinId,
    getBinArrayIndexesCoverage: mod.getBinArrayIndexesCoverage ?? mod.default.getBinArrayIndexesCoverage,
    getBinArrayKeysCoverage: mod.getBinArrayKeysCoverage ?? mod.default.getBinArrayKeysCoverage,
    BIN_ARRAY_FEE: mod.BIN_ARRAY_FEE ?? 0.071,
  };
```

In `createChainContext`, set the default `sendTx` in the returned object (after `fetchImpl`):
```typescript
    sendTx:
      opts.sendTx ?? ((tx, signers) => sendAndConfirmTransaction(connection, tx, signers)),
```

NOTE: if TypeScript complains that `mod.getBinArrayIndexesCoverage` may be undefined under the cast, the `?? mod.default....` fallback handles runtime; keep the cast loose (it's `as unknown as {...}`).

- [ ] **Step 5: Extend `test/helpers/chain.ts`**

In `makeTestContext`, extend `noopSdk` to include the new fns (so it still satisfies `DlmmSdk`):
```typescript
    getBinArrayIndexesCoverage: () => [],
    getBinArrayKeysCoverage: () => [],
    BIN_ARRAY_FEE: 0.071,
```
(add these inside the `noopSdk` object literal, before the closing `} as unknown as DlmmSdk;`).

And add a default `sendTx` to the returned context (before the `...overrides` spread):
```typescript
    sendTx: (async () => {
      throw new Error("sendTx not stubbed");
    }) as ChainContext["sendTx"],
```

- [ ] **Step 6: Run test, confirm PASS (2 tests).** `npx vitest run test/chain/sendTx.test.ts`
- [ ] **Step 7: `npm run typecheck && npm test` (all green — expect 64).**
- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat(chain): extend SDK types + ChainContext.sendTx for lifecycle"
```

---

## Task 2: Lifecycle helpers (amounts, strategy, bin-array preflight)

**Files:**
- Create: `src/chain/lifecycleHelpers.ts`
- Test: `test/chain/lifecycleHelpers.test.ts`

- [ ] **Step 1: Write the failing test `test/chain/lifecycleHelpers.test.ts`**

```typescript
import { expect, test, vi } from "vitest";
import BN from "bn.js";
import {
  solToLamports,
  tokenToLamports,
  strategyTypeFor,
  assertBinArraysExist,
  DLMM_PROGRAM_ID,
} from "../../src/chain/lifecycleHelpers.js";
import { makeTestContext } from "../helpers/chain.js";

test("solToLamports converts SOL to integer lamports BN", () => {
  expect(solToLamports(1.5).toString()).toBe("1500000000");
  expect(solToLamports(0).toString()).toBe("0");
});

test("tokenToLamports respects decimals and floors", () => {
  expect(tokenToLamports(2, 6).toString()).toBe("2000000");
  expect(tokenToLamports(1.2345678, 6).toString()).toBe("1234567"); // floored
});

test("strategyTypeFor maps known strategies, throws on unknown", () => {
  const sdk = { StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 } } as any;
  expect(strategyTypeFor(sdk, "spot")).toBe(0);
  expect(strategyTypeFor(sdk, "curve")).toBe(1);
  expect(strategyTypeFor(sdk, "bid_ask")).toBe(2);
  expect(() => strategyTypeFor(sdk, "nope" as any)).toThrow();
});

test("assertBinArraysExist passes when all bin arrays present", async () => {
  const keys = [{}, {}]; // 2 fake pubkeys
  const ctx = makeTestContext({
    sdk: {
      ...makeTestContext().sdk,
      getBinArrayIndexesCoverage: () => [new BN(0), new BN(1)],
      getBinArrayKeysCoverage: () => keys as any,
      BIN_ARRAY_FEE: 0.071,
    } as any,
    connection: { getMultipleAccountsInfo: vi.fn(async () => [{ data: [] }, { data: [] }]) } as any,
  });
  await expect(
    assertBinArraysExist(ctx, "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC", 90, 110),
  ).resolves.toBeUndefined();
});

test("assertBinArraysExist throws when a bin array is missing", async () => {
  const ctx = makeTestContext({
    sdk: {
      ...makeTestContext().sdk,
      getBinArrayIndexesCoverage: () => [new BN(0), new BN(1)],
      getBinArrayKeysCoverage: () => [{}, {}] as any,
      BIN_ARRAY_FEE: 0.071,
    } as any,
    connection: { getMultipleAccountsInfo: vi.fn(async () => [{ data: [] }, null]) } as any,
  });
  await expect(
    assertBinArraysExist(ctx, "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC", 90, 110),
  ).rejects.toThrow(/bin-array/i);
});

test("DLMM_PROGRAM_ID is the mainnet program", () => {
  expect(DLMM_PROGRAM_ID).toBe("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/chain/lifecycleHelpers.test.ts`

- [ ] **Step 3: Implement `src/chain/lifecycleHelpers.ts`**

```typescript
import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";

export const DLMM_PROGRAM_ID = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";

export type StrategyName = "spot" | "curve" | "bid_ask";

const STRATEGY_KEY: Record<StrategyName, string> = {
  spot: "Spot",
  curve: "Curve",
  bid_ask: "BidAsk",
};

/** SOL (9 decimals) → integer lamports BN, floored. */
export function solToLamports(amountSol: number): BN {
  return new BN(Math.floor(amountSol * 1e9));
}

/** Token UI amount → integer smallest-unit BN, floored. */
export function tokenToLamports(amount: number, decimals: number): BN {
  return new BN(Math.floor(amount * 10 ** decimals));
}

/** Resolve the SDK StrategyType enum value for a strategy name. */
export function strategyTypeFor(sdk: ChainContext["sdk"], strategy: StrategyName): number {
  const key = STRATEGY_KEY[strategy];
  const value = key === undefined ? undefined : sdk.StrategyType[key];
  if (value === undefined) {
    throw new Error(`unknown strategy: ${strategy}`);
  }
  return value;
}

/**
 * Refuse to deploy into a bin range that needs Meteora bin-array initialization,
 * which costs ~BIN_ARRAY_FEE SOL of NON-REFUNDABLE pool rent per missing array.
 * Throws if any covering bin array account does not yet exist.
 */
export async function assertBinArraysExist(
  ctx: ChainContext,
  poolAddress: string,
  minBinId: number,
  maxBinId: number,
): Promise<void> {
  const lower = new BN(Math.min(minBinId, maxBinId));
  const upper = new BN(Math.max(minBinId, maxBinId));
  const keys = ctx.sdk.getBinArrayKeysCoverage(
    lower,
    upper,
    new PublicKey(poolAddress),
    new PublicKey(DLMM_PROGRAM_ID),
  );
  if (keys.length === 0) return;
  const accounts = await ctx.connection.getMultipleAccountsInfo(keys as PublicKey[]);
  const missing = accounts.filter((a) => a === null).length;
  if (missing > 0) {
    const fee = missing * (ctx.sdk.BIN_ARRAY_FEE ?? 0.071);
    throw new Error(
      `deploy refused: range needs ${missing} missing bin-array initialization(s) (~${fee} SOL non-refundable rent)`,
    );
  }
}
```

- [ ] **Step 4: Run, confirm PASS (6 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(chain): lifecycle helpers (amounts, strategy, bin-array preflight)"`

---

## Task 3: claimFees

**Files:**
- Create: `src/chain/claim.ts`
- Test: `test/chain/claim.test.ts`

- [ ] **Step 1: Write the failing test `test/chain/claim.test.ts`**

```typescript
import { expect, test, vi } from "vitest";
import { claimFees } from "../../src/chain/claim.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmPool } from "../../src/chain/types.js";

const POOL = "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC";
const POS = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

function ctxWithPool(pool: Partial<DlmmPool>, over = {}) {
  const base = makeTestContext(over);
  return makeTestContext({
    ...over,
    sdk: { ...base.sdk, DLMM: { ...base.sdk.DLMM, create: async () => pool as DlmmPool } } as any,
  });
}

test("dry run does not send and reports simulated", async () => {
  const sendTx = vi.fn();
  const ctx = ctxWithPool({}, { dryRun: true, sendTx });
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL });
  expect(out.dryRun).toBe(true);
  expect(sendTx).not.toHaveBeenCalled();
});

test("sends each claim tx and reports claimed", async () => {
  const sendTx = vi.fn(async () => "SIG");
  const pool = {
    getPosition: vi.fn(async () => ({ publicKey: { toString: () => POS }, positionData: { lowerBinId: 0, upperBinId: 0, positionBinData: [] } })),
    claimSwapFee: vi.fn(async () => [{} as any, {} as any]), // 2 txs
  } as unknown as DlmmPool;
  const ctx = ctxWithPool(pool, { dryRun: false, sendTx });
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL });
  expect(out.success).toBe(true);
  expect(out.claimed).toBe(true);
  expect(sendTx).toHaveBeenCalledTimes(2);
  expect(out.txs).toEqual(["SIG", "SIG"]);
});

test("no fees → claimed false, no sends", async () => {
  const sendTx = vi.fn(async () => "SIG");
  const pool = {
    getPosition: vi.fn(async () => ({ publicKey: { toString: () => POS }, positionData: { lowerBinId: 0, upperBinId: 0, positionBinData: [] } })),
    claimSwapFee: vi.fn(async () => []),
  } as unknown as DlmmPool;
  const ctx = ctxWithPool(pool, { dryRun: false, sendTx });
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL });
  expect(out.claimed).toBe(false);
  expect(sendTx).not.toHaveBeenCalled();
});

test("SDK error returns {success:false}, does not throw", async () => {
  const pool = { getPosition: vi.fn(async () => { throw new Error("rpc down"); }) } as unknown as DlmmPool;
  const ctx = ctxWithPool(pool, { dryRun: false, sendTx: vi.fn() });
  const out = await claimFees(ctx, { positionAddress: POS, poolAddress: POOL });
  expect(out.success).toBe(false);
  expect(out.error).toBeTruthy();
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/chain/claim.test.ts`

- [ ] **Step 3: Implement `src/chain/claim.ts`**

```typescript
import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";

export interface ClaimArgs {
  positionAddress: string;
  poolAddress: string;
}

export interface ClaimResult {
  success: boolean;
  dryRun?: boolean;
  claimed?: boolean;
  txs?: string[];
  error?: string;
}

/** Claim accrued swap fees for a position. Honors ctx.dryRun. */
export async function claimFees(ctx: ChainContext, args: ClaimArgs): Promise<ClaimResult> {
  if (ctx.dryRun) {
    return { success: true, dryRun: true };
  }
  try {
    const pool = await ctx.sdk.DLMM.create(ctx.connection, new PublicKey(args.poolAddress));
    const positionData = await pool.getPosition(new PublicKey(args.positionAddress));
    const txs = await pool.claimSwapFee({ owner: ctx.wallet.publicKey, position: positionData });
    if (txs.length === 0) {
      return { success: true, claimed: false, txs: [] };
    }
    const sigs: string[] = [];
    for (const tx of txs) {
      sigs.push(await ctx.sendTx(tx, [ctx.wallet]));
    }
    return { success: true, claimed: true, txs: sigs };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}
```

- [ ] **Step 4: Run, confirm PASS (4 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(chain): claimFees (dry-run aware)"`

---

## Task 4: closePosition (+ base→SOL auto-swap)

**Files:**
- Create: `src/chain/close.ts`
- Test: `test/chain/close.test.ts`

- [ ] **Step 1: Write the failing test `test/chain/close.test.ts`**

```typescript
import { expect, test, vi } from "vitest";
import BN from "bn.js";
import { closePosition } from "../../src/chain/close.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmPool } from "../../src/chain/types.js";

const POOL = "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC";
const POS = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const BASE = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function ctxWith(pool: Partial<DlmmPool>, over = {}) {
  const base = makeTestContext(over);
  return makeTestContext({
    ...over,
    sdk: { ...base.sdk, DLMM: { ...base.sdk.DLMM, create: async () => pool as DlmmPool } } as any,
  });
}

function positionWithLiquidity(liq: string) {
  return {
    publicKey: { toString: () => POS },
    positionData: { lowerBinId: 90, upperBinId: 110, positionBinData: [{ positionLiquidity: liq }] },
  };
}

test("dry run does not send or swap", async () => {
  const sendTx = vi.fn();
  const ctx = ctxWith({}, { dryRun: true, sendTx });
  const out = await closePosition(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE });
  expect(out.dryRun).toBe(true);
  expect(sendTx).not.toHaveBeenCalled();
});

test("with liquidity: claims, removeLiquidity(bps=10000, claimAndClose), sends", async () => {
  const sendTx = vi.fn(async () => "SIG");
  const removeLiquidity = vi.fn(async () => ({}) as any);
  const pool = {
    getPosition: vi.fn(async () => positionWithLiquidity("100")),
    claimSwapFee: vi.fn(async () => []),
    removeLiquidity,
    closePosition: vi.fn(),
  } as unknown as DlmmPool;
  const ctx = ctxWith(pool, { dryRun: false, sendTx });
  const out = await closePosition(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, skipSwap: true });
  expect(out.success).toBe(true);
  expect(removeLiquidity).toHaveBeenCalledTimes(1);
  const params = removeLiquidity.mock.calls[0][0] as any;
  expect(params.bps.toString()).toBe(new BN(10000).toString());
  expect(params.shouldClaimAndClose).toBe(true);
  expect(params.fromBinId).toBe(90);
  expect(params.toBinId).toBe(110);
  expect(sendTx).toHaveBeenCalled();
});

test("no liquidity: calls closePosition (not removeLiquidity)", async () => {
  const sendTx = vi.fn(async () => "SIG");
  const closeP = vi.fn(async () => ({}) as any);
  const removeLiquidity = vi.fn();
  const pool = {
    getPosition: vi.fn(async () => positionWithLiquidity("0")),
    claimSwapFee: vi.fn(async () => []),
    removeLiquidity,
    closePosition: closeP,
  } as unknown as DlmmPool;
  const ctx = ctxWith(pool, { dryRun: false, sendTx });
  const out = await closePosition(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE, skipSwap: true });
  expect(out.success).toBe(true);
  expect(closeP).toHaveBeenCalledTimes(1);
  expect(removeLiquidity).not.toHaveBeenCalled();
});

test("SDK error returns {success:false}, does not throw", async () => {
  const pool = { getPosition: vi.fn(async () => { throw new Error("boom"); }) } as unknown as DlmmPool;
  const ctx = ctxWith(pool, { dryRun: false, sendTx: vi.fn() });
  const out = await closePosition(ctx, { positionAddress: POS, poolAddress: POOL, baseMint: BASE });
  expect(out.success).toBe(false);
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/chain/close.test.ts`

- [ ] **Step 3: Implement `src/chain/close.ts`**

```typescript
import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import { SOL_MINT } from "./context.js";
import type { Transaction } from "@solana/web3.js";
import { getWalletBalances } from "./balances.js";
import { swapToken } from "./swap.js";

export interface CloseArgs {
  positionAddress: string;
  poolAddress: string;
  baseMint: string;
  /** Skip the base→SOL auto-swap after closing (default false). */
  skipSwap?: boolean;
}

export interface CloseResult {
  success: boolean;
  dryRun?: boolean;
  txs?: string[];
  autoSwapped?: boolean;
  solReceived?: number;
  error?: string;
}

const WIDE_LOWER = -887272;
const WIDE_UPPER = 887272;

async function sendMany(ctx: ChainContext, txs: Transaction | Transaction[]): Promise<string[]> {
  const arr = Array.isArray(txs) ? txs : [txs];
  const sigs: string[] = [];
  for (const tx of arr) sigs.push(await ctx.sendTx(tx, [ctx.wallet]));
  return sigs;
}

/** Close a position (claim + remove all liquidity, or close-if-empty), then auto-swap base→SOL. */
export async function closePosition(ctx: ChainContext, args: CloseArgs): Promise<CloseResult> {
  if (ctx.dryRun) {
    return { success: true, dryRun: true };
  }
  try {
    const pool = await ctx.sdk.DLMM.create(ctx.connection, new PublicKey(args.poolAddress));
    const positionPubkey = new PublicKey(args.positionAddress);
    const pd = await pool.getPosition(positionPubkey);
    const data = pd.positionData;
    const fromBinId = data.lowerBinId ?? WIDE_LOWER;
    const toBinId = data.upperBinId ?? WIDE_UPPER;
    const hasLiquidity = (data.positionBinData ?? []).some(
      (b) => new BN(b.positionLiquidity || "0").gt(new BN(0)),
    );

    const txs: string[] = [];
    if (hasLiquidity) {
      const closeTx = await pool.removeLiquidity({
        user: ctx.wallet.publicKey,
        position: positionPubkey,
        fromBinId,
        toBinId,
        bps: new BN(10000),
        shouldClaimAndClose: true,
      });
      txs.push(...(await sendMany(ctx, closeTx)));
    } else {
      const closeTx = await pool.closePosition({
        owner: ctx.wallet.publicKey,
        position: { publicKey: positionPubkey },
      });
      txs.push(...(await sendMany(ctx, closeTx)));
    }

    const result: CloseResult = { success: true, txs };

    // Auto-swap the freed base token back to SOL.
    if (!args.skipSwap && args.baseMint && args.baseMint !== SOL_MINT) {
      try {
        const balances = await getWalletBalances(ctx);
        const tok = balances.tokens.find((t) => t.mint === args.baseMint);
        if (tok && tok.amount > 0) {
          const swap = await swapToken(ctx, {
            inputMint: args.baseMint,
            outputMint: SOL_MINT,
            amount: tok.amount,
          });
          if (swap.success) {
            result.autoSwapped = true;
            result.solReceived = swap.amountOut;
          }
        }
      } catch {
        // Auto-swap is best-effort; the close already succeeded.
      }
    }
    return result;
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}
```

- [ ] **Step 4: Run, confirm PASS (4 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(chain): closePosition with base->SOL auto-swap"`

---

## Task 5: deployPosition (standard + wide-range, with preflight)

**Files:**
- Create: `src/chain/deploy.ts`
- Test: `test/chain/deploy.test.ts`

- [ ] **Step 1: Write the failing test `test/chain/deploy.test.ts`**

```typescript
import { expect, test, vi } from "vitest";
import { deployPosition } from "../../src/chain/deploy.js";
import { makeTestContext } from "../helpers/chain.js";
import type { DlmmPool } from "../../src/chain/types.js";

const POOL = "9zVTizXqYsvW5krytQgeMhDyGNb7KnMW9kDF7ooS2ndC";

function makePool(over: Partial<DlmmPool> = {}): DlmmPool {
  return {
    lbPair: { binStep: 25, tokenXMint: { toString: () => "BaseMint" }, tokenYMint: { toString: () => "So111" } },
    getActiveBin: async () => ({ binId: 100, price: "1000000000" }),
    fromPricePerLamport: (n: number) => n / 1e9,
    initializePositionAndAddLiquidityByStrategy: vi.fn(async () => ({}) as any),
    addLiquidityByStrategyChunkable: vi.fn(async () => [{}] as any),
    createExtendedEmptyPosition: vi.fn(async () => [{}] as any),
    ...over,
  } as unknown as DlmmPool;
}

function ctxWith(pool: DlmmPool, over = {}) {
  const base = makeTestContext(over);
  return makeTestContext({
    ...over,
    sdk: {
      ...base.sdk,
      DLMM: { ...base.sdk.DLMM, create: async () => pool },
      StrategyType: { Spot: 0, Curve: 1, BidAsk: 2 },
      getBinArrayKeysCoverage: () => [{}, {}] as any,
      getBinArrayIndexesCoverage: () => [],
      BIN_ARRAY_FEE: 0.071,
    } as any,
    connection: { getMultipleAccountsInfo: vi.fn(async () => [{ data: [] }, { data: [] }]) } as any,
  });
}

const deployArgs = { poolAddress: POOL, strategy: "spot" as const, amountSol: 1, binsBelow: 10, binsAbove: 10 };

test("dry run: computes range, runs preflight, does NOT send", async () => {
  const pool = makePool();
  const sendTx = vi.fn();
  const ctx = ctxWith(pool, { dryRun: true, sendTx });
  const out = await deployPosition(ctx, deployArgs);
  expect(out.dryRun).toBe(true);
  expect(out.lowerBinId).toBe(90);
  expect(out.upperBinId).toBe(110);
  expect(sendTx).not.toHaveBeenCalled();
});

test("standard path (<=69 bins): initializePositionAndAddLiquidityByStrategy + signs with new position", async () => {
  const pool = makePool();
  const sendTx = vi.fn(async () => "SIG");
  const ctx = ctxWith(pool, { dryRun: false, sendTx });
  const out = await deployPosition(ctx, deployArgs);
  expect(out.success).toBe(true);
  expect(out.position).toBeTruthy();
  expect(pool.initializePositionAndAddLiquidityByStrategy).toHaveBeenCalledTimes(1);
  // signer array includes wallet + new position (2 signers)
  expect(sendTx).toHaveBeenCalledTimes(1);
  expect((sendTx.mock.calls[0][1] as unknown[]).length).toBe(2);
  const params = (pool.initializePositionAndAddLiquidityByStrategy as any).mock.calls[0][0];
  expect(params.totalYAmount.toString()).toBe("1000000000"); // 1 SOL
  expect(params.strategy.strategyType).toBe(0); // Spot
});

test("wide path (>69 bins): createExtendedEmptyPosition + addLiquidityByStrategyChunkable", async () => {
  const pool = makePool();
  const sendTx = vi.fn(async () => "SIG");
  const ctx = ctxWith(pool, { dryRun: false, sendTx });
  const out = await deployPosition(ctx, { ...deployArgs, binsBelow: 40, binsAbove: 40 }); // 81 bins
  expect(out.success).toBe(true);
  expect(pool.createExtendedEmptyPosition).toHaveBeenCalledTimes(1);
  expect(pool.addLiquidityByStrategyChunkable).toHaveBeenCalledTimes(1);
  expect(pool.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();
});

test("preflight failure (missing bin array) returns {success:false}, no send", async () => {
  const pool = makePool();
  const sendTx = vi.fn();
  const ctx = ctxWith(pool, { dryRun: false, sendTx });
  // override connection to report a missing bin array
  (ctx.connection.getMultipleAccountsInfo as any) = vi.fn(async () => [{ data: [] }, null]);
  const out = await deployPosition(ctx, deployArgs);
  expect(out.success).toBe(false);
  expect(out.error).toMatch(/bin-array/i);
  expect(sendTx).not.toHaveBeenCalled();
});
```

- [ ] **Step 2: Run, confirm FAIL.** `npx vitest run test/chain/deploy.test.ts`

- [ ] **Step 3: Implement `src/chain/deploy.ts`**

```typescript
import BN from "bn.js";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { Transaction } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import {
  assertBinArraysExist,
  solToLamports,
  strategyTypeFor,
  tokenToLamports,
  type StrategyName,
} from "./lifecycleHelpers.js";

/** Above this many bins, Solana realloc limits force the two-phase chunked path. */
const MAX_SINGLE_TX_BINS = 69;

export interface DeployArgs {
  poolAddress: string;
  strategy: StrategyName;
  amountSol: number; // token Y (SOL) to deposit
  binsBelow: number; // bins below the active bin
  binsAbove: number; // bins above the active bin
  amountBase?: number; // optional token X to deposit (UI amount)
}

export interface DeployResult {
  success: boolean;
  dryRun?: boolean;
  position?: string;
  txs?: string[];
  lowerBinId?: number;
  upperBinId?: number;
  error?: string;
}

async function sendMany(ctx: ChainContext, txs: Transaction | Transaction[], signers: Keypair[]): Promise<string[]> {
  const arr = Array.isArray(txs) ? txs : [txs];
  const sigs: string[] = [];
  for (let i = 0; i < arr.length; i++) {
    // For chunked create, only the first tx needs the position keypair as signer.
    sigs.push(await ctx.sendTx(arr[i], i === 0 ? signers : signers.slice(0, 1)));
  }
  return sigs;
}

/** Open a position and add liquidity around the active bin. Honors ctx.dryRun. */
export async function deployPosition(ctx: ChainContext, args: DeployArgs): Promise<DeployResult> {
  try {
    const pool = await ctx.sdk.DLMM.create(ctx.connection, new PublicKey(args.poolAddress));
    const active = await pool.getActiveBin();
    const minBinId = active.binId - args.binsBelow;
    const maxBinId = active.binId + args.binsAbove;
    const totalBins = maxBinId - minBinId + 1;

    // Preflight: refuse ranges that would cost non-refundable bin-array rent.
    await assertBinArraysExist(ctx, args.poolAddress, minBinId, maxBinId);

    const strategyType = strategyTypeFor(ctx.sdk, args.strategy);
    const totalYAmount = solToLamports(args.amountSol);
    let totalXAmount = new BN(0);
    if (args.amountBase && args.amountBase > 0) {
      const info = await ctx.connection.getParsedAccountInfo(new PublicKey(pool.lbPair.tokenXMint.toString()));
      const decimals = (info.value?.data as { parsed?: { info?: { decimals?: number } } } | undefined)?.parsed?.info?.decimals ?? 9;
      totalXAmount = tokenToLamports(args.amountBase, decimals);
    }

    if (ctx.dryRun) {
      return { success: true, dryRun: true, lowerBinId: minBinId, upperBinId: maxBinId };
    }

    const newPosition = Keypair.generate();
    const strategy = { minBinId, maxBinId, strategyType };
    const txs: string[] = [];

    if (totalBins > MAX_SINGLE_TX_BINS) {
      const createTxs = await pool.createExtendedEmptyPosition(
        minBinId,
        maxBinId,
        newPosition.publicKey,
        ctx.wallet.publicKey,
      );
      txs.push(...(await sendMany(ctx, createTxs, [ctx.wallet, newPosition])));
      const addTxs = await pool.addLiquidityByStrategyChunkable({
        positionPubKey: newPosition.publicKey,
        user: ctx.wallet.publicKey,
        totalXAmount,
        totalYAmount,
        strategy,
        slippage: 10,
      });
      txs.push(...(await sendMany(ctx, addTxs, [ctx.wallet])));
    } else {
      const tx = await pool.initializePositionAndAddLiquidityByStrategy({
        positionPubKey: newPosition.publicKey,
        user: ctx.wallet.publicKey,
        totalXAmount,
        totalYAmount,
        strategy,
        slippage: 1000,
      });
      txs.push(...(await sendMany(ctx, tx, [ctx.wallet, newPosition])));
    }

    return {
      success: true,
      position: newPosition.publicKey.toString(),
      txs,
      lowerBinId: minBinId,
      upperBinId: maxBinId,
    };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}
```

- [ ] **Step 4: Run, confirm PASS (4 tests).**
- [ ] **Step 5: `npm run typecheck && npm test` green.**
- [ ] **Step 6: Commit** `git add -A && git commit -m "feat(chain): deployPosition (standard + wide-range, bin-array preflight)"`

---

## Done criteria

- `npm test` green: Plans 1–3 suites + new lifecycle tests.
- Every signing path (deploy/close/claim) short-circuits on `ctx.dryRun` with a simulated result and no `sendTx` call.
- All three operations return `{success:false, error}` on any thrown SDK/RPC error — never throw out (so the guardian loop can't crash).
- Deploy refuses ranges needing bin-array initialization (preflight), uses the chunked path above 69 bins, and co-signs with the new position keypair.
- Close removes all liquidity (bps=10000, claim-and-close) when liquidity exists, else closes the empty position, then best-effort auto-swaps base→SOL.
- `sendTx` is injected via `ChainContext`, so no test ever signs or sends a real transaction.
- Note for Plan 6 (guardian): the guardian wraps these and records results to `decisions`/`positions`; the on-chain `position` pubkey returned by deploy is what gets stored as `positions.id`.
```
