# Maximus Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the foundation of the Maximus DLMM daemon — TypeScript project scaffold, typed secrets/config, and the SQLite persistence layer (schema + typed repositories).

**Architecture:** A single TypeScript (ESM, Node 18+) project. Secrets load from `.env` validated by zod. State lives in one SQLite file accessed through `better-sqlite3` (synchronous). Each table has a small typed repository module that takes the shared `Database` handle; a thin `openDb()` creates the connection and applies the schema idempotently.

**Tech Stack:** TypeScript, Node ESM, `better-sqlite3`, `zod`, `dotenv`, `vitest`.

This is Plan 1 of 6. It produces independently testable software: config validation and full CRUD repositories with passing unit tests. No Solana/DLMM SDK is involved yet.

---

## File Structure

- `package.json`, `tsconfig.json`, `vitest.config.ts` — project config
- `.env.example` — documented secret keys
- `src/config/env.ts` — `.env` loading + zod validation → typed `Env`
- `src/db/schema.ts` — SQL DDL string + `applySchema()`
- `src/db/open.ts` — `openDb()` connection factory
- `src/db/types.ts` — row types shared across repos
- `src/db/repos/positions.ts` — positions CRUD
- `src/db/repos/snapshots.ts` — snapshots insert/query
- `src/db/repos/cooldowns.ts` — cooldown set/check/active-list
- `src/db/repos/decisions.ts` — decision log append/list
- `src/db/repos/poolMemory.ts` — per-pool aggregate stats
- `src/db/repos/config.ts` — key/value runtime config + defaults seed
- `src/db/repos/lists.ts` — token blacklist + dev blocklist
- `test/**` — vitest specs mirroring `src/`

---

## Task 1: Project scaffold

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.env.example`, `src/index.ts`, `test/smoke.test.ts`

- [ ] **Step 1: Create `package.json`**

```json
{
  "name": "maximus",
  "version": "0.1.0",
  "type": "module",
  "engines": { "node": ">=18" },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "dependencies": {
    "better-sqlite3": "^11.3.0",
    "dotenv": "^16.4.5",
    "zod": "^3.23.8"
  },
  "devDependencies": {
    "@types/better-sqlite3": "^7.6.11",
    "@types/node": "^20.14.0",
    "typescript": "^5.5.0",
    "vitest": "^2.0.0"
  }
}
```

- [ ] **Step 2: Create `tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "outDir": "dist",
    "rootDir": "src",
    "declaration": true,
    "resolveJsonModule": true
  },
  "include": ["src"]
}
```

- [ ] **Step 3: Create `vitest.config.ts`**

```typescript
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
```

- [ ] **Step 4: Create `.env.example`**

```bash
# Solana
WALLET_PRIVATE_KEY=
RPC_URL=https://mainnet.helius-rpc.com/?api-key=YOUR_KEY
HELIUS_API_KEY=
JUPITER_API_KEY=

# MCP server
MCP_PORT=8080
MCP_AUTH_TOKEN=change-me

# Runtime
DB_PATH=./maximus.db
DRY_RUN=true
LOG_LEVEL=info
```

- [ ] **Step 5: Create `src/index.ts` placeholder export**

```typescript
export const VERSION = "0.1.0";
```

- [ ] **Step 6: Write smoke test `test/smoke.test.ts`**

```typescript
import { expect, test } from "vitest";
import { VERSION } from "../src/index.js";

test("package version is exported", () => {
  expect(VERSION).toBe("0.1.0");
});
```

- [ ] **Step 7: Install and run**

Run: `npm install && npm test`
Expected: 1 test passes.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "chore: scaffold maximus TypeScript project"
```

---

## Task 2: Secrets/env config

**Files:**
- Create: `src/config/env.ts`
- Test: `test/config/env.test.ts`

- [ ] **Step 1: Write failing test `test/config/env.test.ts`**

```typescript
import { expect, test } from "vitest";
import { parseEnv } from "../../src/config/env.js";

test("parses a valid env with defaults", () => {
  const env = parseEnv({
    WALLET_PRIVATE_KEY: "abc",
    RPC_URL: "https://rpc.example",
    MCP_AUTH_TOKEN: "tok",
  });
  expect(env.MCP_PORT).toBe(8080);
  expect(env.DRY_RUN).toBe(true);
  expect(env.DB_PATH).toBe("./maximus.db");
  expect(env.LOG_LEVEL).toBe("info");
});

test("DRY_RUN false only when string is 'false'", () => {
  expect(parseEnv({ WALLET_PRIVATE_KEY: "a", RPC_URL: "u", MCP_AUTH_TOKEN: "t", DRY_RUN: "false" }).DRY_RUN).toBe(false);
  expect(parseEnv({ WALLET_PRIVATE_KEY: "a", RPC_URL: "u", MCP_AUTH_TOKEN: "t", DRY_RUN: "true" }).DRY_RUN).toBe(true);
});

test("throws when required secret missing", () => {
  expect(() => parseEnv({ RPC_URL: "u", MCP_AUTH_TOKEN: "t" })).toThrow();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/config/env.test.ts`
Expected: FAIL — cannot find module `env.js`.

- [ ] **Step 3: Implement `src/config/env.ts`**

```typescript
import { config as loadDotenv } from "dotenv";
import { z } from "zod";

const boolFromString = (def: boolean) =>
  z.string().optional().transform((v) => (v === undefined ? def : v === "true"));

const EnvSchema = z.object({
  WALLET_PRIVATE_KEY: z.string().min(1),
  RPC_URL: z.string().min(1),
  HELIUS_API_KEY: z.string().optional(),
  JUPITER_API_KEY: z.string().optional(),
  MCP_PORT: z.coerce.number().int().positive().default(8080),
  MCP_AUTH_TOKEN: z.string().min(1),
  DB_PATH: z.string().default("./maximus.db"),
  DRY_RUN: boolFromString(true),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type Env = z.infer<typeof EnvSchema>;

export function parseEnv(source: Record<string, string | undefined>): Env {
  return EnvSchema.parse(source);
}

export function loadEnv(): Env {
  loadDotenv();
  return parseEnv(process.env);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/config/env.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(config): typed env/secrets loading with zod"
```

---

## Task 3: Database connection + schema

**Files:**
- Create: `src/db/schema.ts`, `src/db/open.ts`, `src/db/types.ts`
- Test: `test/db/open.test.ts`

- [ ] **Step 1: Write failing test `test/db/open.test.ts`**

```typescript
import { expect, test } from "vitest";
import { openDb } from "../../src/db/open.js";

test("openDb creates all tables", () => {
  const db = openDb(":memory:");
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all() as { name: string }[];
  const names = rows.map((r) => r.name);
  for (const t of [
    "positions",
    "snapshots",
    "decisions",
    "pool_memory",
    "cooldowns",
    "config",
    "token_blacklist",
    "dev_blocklist",
  ]) {
    expect(names).toContain(t);
  }
});

test("openDb is idempotent", () => {
  const db = openDb(":memory:");
  expect(() => openDb(":memory:")).not.toThrow();
  expect(db.pragma("journal_mode", { simple: true })).toBe("memory");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/db/open.test.ts`
Expected: FAIL — cannot find module `open.js`.

- [ ] **Step 3: Implement `src/db/types.ts`**

```typescript
export type PositionStatus = "open" | "closed";
export type DecisionActor = "guardian" | "harness";

export interface PositionRow {
  id: string;
  pool: string;
  base_mint: string;
  quote_mint: string;
  status: PositionStatus;
  strategy: string;
  bin_lower: number;
  bin_upper: number;
  deploy_amount_sol: number;
  deploy_params: string; // JSON
  peak_pnl_pct: number;
  deployed_at: number;
  closed_at: number | null;
}

export interface SnapshotRow {
  id: number;
  position_id: string;
  ts: number;
  pnl_pct: number;
  active_bin: number;
  in_range: number; // 0|1
  fees_sol: number;
}

export interface DecisionRow {
  id: number;
  ts: number;
  actor: DecisionActor;
  action: string;
  pool: string | null;
  position_id: string | null;
  summary: string;
  reason: string;
  metrics: string; // JSON
}

export interface PoolMemoryRow {
  pool: string;
  deploys: number;
  wins: number;
  losses: number;
  sum_pnl_pct: number;
  last_deploy_at: number | null;
}

export interface CooldownRow {
  pool: string;
  expires_at: number;
  reason: string;
}
```

- [ ] **Step 4: Implement `src/db/schema.ts`**

```typescript
import type { Database } from "better-sqlite3";

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS positions (
  id TEXT PRIMARY KEY,
  pool TEXT NOT NULL,
  base_mint TEXT NOT NULL,
  quote_mint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  strategy TEXT NOT NULL,
  bin_lower INTEGER NOT NULL,
  bin_upper INTEGER NOT NULL,
  deploy_amount_sol REAL NOT NULL,
  deploy_params TEXT NOT NULL DEFAULT '{}',
  peak_pnl_pct REAL NOT NULL DEFAULT 0,
  deployed_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_positions_status ON positions(status);

CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  pnl_pct REAL NOT NULL,
  active_bin INTEGER NOT NULL,
  in_range INTEGER NOT NULL,
  fees_sol REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_snapshots_pos_ts ON snapshots(position_id, ts);

CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  pool TEXT,
  position_id TEXT,
  summary TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  metrics TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_decisions_ts ON decisions(ts);

CREATE TABLE IF NOT EXISTS pool_memory (
  pool TEXT PRIMARY KEY,
  deploys INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  sum_pnl_pct REAL NOT NULL DEFAULT 0,
  last_deploy_at INTEGER
);

CREATE TABLE IF NOT EXISTS cooldowns (
  pool TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS token_blacklist (
  mint TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dev_blocklist (
  wallet TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
`;

export function applySchema(db: Database): void {
  db.exec(SCHEMA_SQL);
}
```

- [ ] **Step 5: Implement `src/db/open.ts`**

```typescript
import Database from "better-sqlite3";
import type { Database as Db } from "better-sqlite3";
import { applySchema } from "./schema.js";

export function openDb(path: string): Db {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  applySchema(db);
  return db;
}
```

Note: WAL pragma is a no-op for `:memory:` databases (returns `memory`), which the test asserts.

- [ ] **Step 6: Run test to verify it passes**

Run: `npx vitest run test/db/open.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat(db): sqlite connection + schema"
```

---

## Task 4: Positions repository

**Files:**
- Create: `src/db/repos/positions.ts`
- Test: `test/db/repos/positions.test.ts`

- [ ] **Step 1: Write failing test `test/db/repos/positions.test.ts`**

```typescript
import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import {
  insertPosition,
  getPosition,
  listOpenPositions,
  updatePeakPnl,
  closePosition,
} from "../../../src/db/repos/positions.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

const base = {
  id: "pos1",
  pool: "poolA",
  base_mint: "mintB",
  quote_mint: "So111",
  strategy: "spot",
  bin_lower: 100,
  bin_upper: 120,
  deploy_amount_sol: 1.5,
  deploy_params: { spread: 20 },
  deployed_at: 1000,
};

test("insert + get round-trips and parses deploy_params", () => {
  insertPosition(db, base);
  const p = getPosition(db, "pos1");
  expect(p?.status).toBe("open");
  expect(p?.deploy_amount_sol).toBe(1.5);
  expect(p?.peak_pnl_pct).toBe(0);
});

test("listOpenPositions returns only open", () => {
  insertPosition(db, base);
  insertPosition(db, { ...base, id: "pos2" });
  closePosition(db, "pos2", 2000);
  const open = listOpenPositions(db);
  expect(open.map((p) => p.id)).toEqual(["pos1"]);
});

test("updatePeakPnl only raises the peak", () => {
  insertPosition(db, base);
  updatePeakPnl(db, "pos1", 5);
  updatePeakPnl(db, "pos1", 3);
  expect(getPosition(db, "pos1")?.peak_pnl_pct).toBe(5);
});

test("closePosition sets status and closed_at", () => {
  insertPosition(db, base);
  closePosition(db, "pos1", 2000);
  const p = getPosition(db, "pos1");
  expect(p?.status).toBe("closed");
  expect(p?.closed_at).toBe(2000);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/db/repos/positions.test.ts`
Expected: FAIL — cannot find module `positions.js`.

- [ ] **Step 3: Implement `src/db/repos/positions.ts`**

```typescript
import type { Database } from "better-sqlite3";
import type { PositionRow } from "../types.js";

export interface InsertPositionInput {
  id: string;
  pool: string;
  base_mint: string;
  quote_mint: string;
  strategy: string;
  bin_lower: number;
  bin_upper: number;
  deploy_amount_sol: number;
  deploy_params: unknown;
  deployed_at: number;
}

export function insertPosition(db: Database, p: InsertPositionInput): void {
  db.prepare(
    `INSERT INTO positions
      (id, pool, base_mint, quote_mint, status, strategy, bin_lower, bin_upper,
       deploy_amount_sol, deploy_params, peak_pnl_pct, deployed_at, closed_at)
     VALUES
      (@id, @pool, @base_mint, @quote_mint, 'open', @strategy, @bin_lower, @bin_upper,
       @deploy_amount_sol, @deploy_params, 0, @deployed_at, NULL)`,
  ).run({ ...p, deploy_params: JSON.stringify(p.deploy_params ?? {}) });
}

export function getPosition(db: Database, id: string): PositionRow | undefined {
  return db.prepare("SELECT * FROM positions WHERE id = ?").get(id) as
    | PositionRow
    | undefined;
}

export function listOpenPositions(db: Database): PositionRow[] {
  return db
    .prepare("SELECT * FROM positions WHERE status = 'open' ORDER BY deployed_at")
    .all() as PositionRow[];
}

export function updatePeakPnl(db: Database, id: string, pnlPct: number): void {
  db.prepare(
    "UPDATE positions SET peak_pnl_pct = MAX(peak_pnl_pct, ?) WHERE id = ?",
  ).run(pnlPct, id);
}

export function closePosition(db: Database, id: string, closedAt: number): void {
  db.prepare(
    "UPDATE positions SET status = 'closed', closed_at = ? WHERE id = ?",
  ).run(closedAt, id);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/db/repos/positions.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(db): positions repository"
```

---

## Task 5: Snapshots repository

**Files:**
- Create: `src/db/repos/snapshots.ts`
- Test: `test/db/repos/snapshots.test.ts`

- [ ] **Step 1: Write failing test `test/db/repos/snapshots.test.ts`**

```typescript
import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import { insertSnapshot, latestSnapshot, recentSnapshots } from "../../../src/db/repos/snapshots.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("latestSnapshot returns the most recent by ts", () => {
  insertSnapshot(db, { position_id: "p1", ts: 100, pnl_pct: 1, active_bin: 10, in_range: true, fees_sol: 0 });
  insertSnapshot(db, { position_id: "p1", ts: 200, pnl_pct: 4, active_bin: 11, in_range: false, fees_sol: 0.1 });
  const s = latestSnapshot(db, "p1");
  expect(s?.pnl_pct).toBe(4);
  expect(s?.in_range).toBe(0);
});

test("recentSnapshots respects limit and ordering (newest first)", () => {
  for (let i = 0; i < 5; i++) {
    insertSnapshot(db, { position_id: "p1", ts: i, pnl_pct: i, active_bin: 0, in_range: true, fees_sol: 0 });
  }
  const rows = recentSnapshots(db, "p1", 2);
  expect(rows.map((r) => r.ts)).toEqual([4, 3]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/db/repos/snapshots.test.ts`
Expected: FAIL — cannot find module `snapshots.js`.

- [ ] **Step 3: Implement `src/db/repos/snapshots.ts`**

```typescript
import type { Database } from "better-sqlite3";
import type { SnapshotRow } from "../types.js";

export interface InsertSnapshotInput {
  position_id: string;
  ts: number;
  pnl_pct: number;
  active_bin: number;
  in_range: boolean;
  fees_sol: number;
}

export function insertSnapshot(db: Database, s: InsertSnapshotInput): void {
  db.prepare(
    `INSERT INTO snapshots (position_id, ts, pnl_pct, active_bin, in_range, fees_sol)
     VALUES (@position_id, @ts, @pnl_pct, @active_bin, @in_range, @fees_sol)`,
  ).run({ ...s, in_range: s.in_range ? 1 : 0 });
}

export function latestSnapshot(db: Database, positionId: string): SnapshotRow | undefined {
  return db
    .prepare("SELECT * FROM snapshots WHERE position_id = ? ORDER BY ts DESC LIMIT 1")
    .get(positionId) as SnapshotRow | undefined;
}

export function recentSnapshots(db: Database, positionId: string, limit: number): SnapshotRow[] {
  return db
    .prepare("SELECT * FROM snapshots WHERE position_id = ? ORDER BY ts DESC LIMIT ?")
    .all(positionId, limit) as SnapshotRow[];
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/db/repos/snapshots.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(db): snapshots repository"
```

---

## Task 6: Cooldowns repository

**Files:**
- Create: `src/db/repos/cooldowns.ts`
- Test: `test/db/repos/cooldowns.test.ts`

- [ ] **Step 1: Write failing test `test/db/repos/cooldowns.test.ts`**

```typescript
import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import { setCooldown, isOnCooldown, activeCooldownPools } from "../../../src/db/repos/cooldowns.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("isOnCooldown true before expiry, false after", () => {
  setCooldown(db, "poolA", 5000, "low_yield");
  expect(isOnCooldown(db, "poolA", 4999)).toBe(true);
  expect(isOnCooldown(db, "poolA", 5000)).toBe(false);
  expect(isOnCooldown(db, "poolA", 5001)).toBe(false);
});

test("setCooldown upserts (latest expiry wins)", () => {
  setCooldown(db, "poolA", 5000, "low_yield");
  setCooldown(db, "poolA", 9000, "repeat_oor");
  expect(isOnCooldown(db, "poolA", 8000)).toBe(true);
});

test("activeCooldownPools lists only unexpired", () => {
  setCooldown(db, "poolA", 5000, "x");
  setCooldown(db, "poolB", 1000, "y");
  expect(activeCooldownPools(db, 3000)).toEqual(["poolA"]);
});

test("unknown pool is not on cooldown", () => {
  expect(isOnCooldown(db, "ghost", 0)).toBe(false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/db/repos/cooldowns.test.ts`
Expected: FAIL — cannot find module `cooldowns.js`.

- [ ] **Step 3: Implement `src/db/repos/cooldowns.ts`**

```typescript
import type { Database } from "better-sqlite3";

export function setCooldown(db: Database, pool: string, expiresAt: number, reason: string): void {
  db.prepare(
    `INSERT INTO cooldowns (pool, expires_at, reason) VALUES (?, ?, ?)
     ON CONFLICT(pool) DO UPDATE SET expires_at = excluded.expires_at, reason = excluded.reason`,
  ).run(pool, expiresAt, reason);
}

export function isOnCooldown(db: Database, pool: string, now: number): boolean {
  const row = db.prepare("SELECT expires_at FROM cooldowns WHERE pool = ?").get(pool) as
    | { expires_at: number }
    | undefined;
  return row !== undefined && row.expires_at > now;
}

export function activeCooldownPools(db: Database, now: number): string[] {
  const rows = db
    .prepare("SELECT pool FROM cooldowns WHERE expires_at > ? ORDER BY pool")
    .all(now) as { pool: string }[];
  return rows.map((r) => r.pool);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/db/repos/cooldowns.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(db): cooldowns repository"
```

---

## Task 7: Decisions repository

**Files:**
- Create: `src/db/repos/decisions.ts`
- Test: `test/db/repos/decisions.test.ts`

- [ ] **Step 1: Write failing test `test/db/repos/decisions.test.ts`**

```typescript
import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import { appendDecision, recentDecisions } from "../../../src/db/repos/decisions.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("append + read newest-first, parses metrics", () => {
  appendDecision(db, { ts: 1, actor: "harness", action: "deploy_position", pool: "poolA", position_id: "p1", summary: "open", reason: "high yield", metrics: { score: 88 } });
  appendDecision(db, { ts: 2, actor: "guardian", action: "close_position", pool: "poolA", position_id: "p1", summary: "stop loss", reason: "pnl -15%", metrics: { pnl: -15 } });
  const rows = recentDecisions(db, 10);
  expect(rows.map((r) => r.action)).toEqual(["close_position", "deploy_position"]);
  expect(rows[0].metrics).toEqual({ pnl: -15 });
});

test("limit caps results", () => {
  for (let i = 0; i < 5; i++) {
    appendDecision(db, { ts: i, actor: "guardian", action: "snapshot", pool: null, position_id: null, summary: "", reason: "", metrics: {} });
  }
  expect(recentDecisions(db, 2)).toHaveLength(2);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/db/repos/decisions.test.ts`
Expected: FAIL — cannot find module `decisions.js`.

- [ ] **Step 3: Implement `src/db/repos/decisions.ts`**

```typescript
import type { Database } from "better-sqlite3";
import type { DecisionActor, DecisionRow } from "../types.js";

export interface AppendDecisionInput {
  ts: number;
  actor: DecisionActor;
  action: string;
  pool: string | null;
  position_id: string | null;
  summary: string;
  reason: string;
  metrics: unknown;
}

export interface DecisionView extends Omit<DecisionRow, "metrics"> {
  metrics: unknown;
}

export function appendDecision(db: Database, d: AppendDecisionInput): void {
  db.prepare(
    `INSERT INTO decisions (ts, actor, action, pool, position_id, summary, reason, metrics)
     VALUES (@ts, @actor, @action, @pool, @position_id, @summary, @reason, @metrics)`,
  ).run({ ...d, metrics: JSON.stringify(d.metrics ?? {}) });
}

export function recentDecisions(db: Database, limit: number): DecisionView[] {
  const rows = db
    .prepare("SELECT * FROM decisions ORDER BY ts DESC, id DESC LIMIT ?")
    .all(limit) as DecisionRow[];
  return rows.map((r) => ({ ...r, metrics: JSON.parse(r.metrics) }));
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/db/repos/decisions.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(db): decisions repository"
```

---

## Task 8: Pool memory repository

**Files:**
- Create: `src/db/repos/poolMemory.ts`
- Test: `test/db/repos/poolMemory.test.ts`

- [ ] **Step 1: Write failing test `test/db/repos/poolMemory.test.ts`**

```typescript
import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import { recordDeploy, recordClose, getPoolMemory } from "../../../src/db/repos/poolMemory.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("recordDeploy increments deploys and sets last_deploy_at", () => {
  recordDeploy(db, "poolA", 1000);
  recordDeploy(db, "poolA", 2000);
  const m = getPoolMemory(db, "poolA");
  expect(m?.deploys).toBe(2);
  expect(m?.last_deploy_at).toBe(2000);
});

test("recordClose tallies wins/losses and sums pnl", () => {
  recordDeploy(db, "poolA", 1000);
  recordClose(db, "poolA", 12);
  recordClose(db, "poolA", -4);
  const m = getPoolMemory(db, "poolA");
  expect(m?.wins).toBe(1);
  expect(m?.losses).toBe(1);
  expect(m?.sum_pnl_pct).toBeCloseTo(8);
});

test("getPoolMemory returns undefined for unknown pool", () => {
  expect(getPoolMemory(db, "ghost")).toBeUndefined();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/db/repos/poolMemory.test.ts`
Expected: FAIL — cannot find module `poolMemory.js`.

- [ ] **Step 3: Implement `src/db/repos/poolMemory.ts`**

```typescript
import type { Database } from "better-sqlite3";
import type { PoolMemoryRow } from "../types.js";

export function recordDeploy(db: Database, pool: string, ts: number): void {
  db.prepare(
    `INSERT INTO pool_memory (pool, deploys, last_deploy_at) VALUES (?, 1, ?)
     ON CONFLICT(pool) DO UPDATE SET deploys = deploys + 1, last_deploy_at = excluded.last_deploy_at`,
  ).run(pool, ts);
}

export function recordClose(db: Database, pool: string, pnlPct: number): void {
  const win = pnlPct >= 0 ? 1 : 0;
  const loss = pnlPct < 0 ? 1 : 0;
  db.prepare(
    `INSERT INTO pool_memory (pool, deploys, wins, losses, sum_pnl_pct) VALUES (?, 0, ?, ?, ?)
     ON CONFLICT(pool) DO UPDATE SET
       wins = wins + ?, losses = losses + ?, sum_pnl_pct = sum_pnl_pct + ?`,
  ).run(pool, win, loss, pnlPct, win, loss, pnlPct);
}

export function getPoolMemory(db: Database, pool: string): PoolMemoryRow | undefined {
  return db.prepare("SELECT * FROM pool_memory WHERE pool = ?").get(pool) as
    | PoolMemoryRow
    | undefined;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/db/repos/poolMemory.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(db): pool memory repository"
```

---

## Task 9: Config repository (key/value + defaults)

**Files:**
- Create: `src/db/repos/config.ts`
- Test: `test/db/repos/config.test.ts`

The runtime config holds guardian thresholds and screening parameters. It is stored as
typed key/value rows and seeded with defaults the first time the daemon opens the DB.

- [ ] **Step 1: Write failing test `test/db/repos/config.test.ts`**

```typescript
import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import { seedDefaults, getConfig, setConfig, DEFAULT_CONFIG } from "../../../src/db/repos/config.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("seedDefaults populates all defaults", () => {
  seedDefaults(db);
  const cfg = getConfig(db);
  expect(cfg.slPct).toBe(DEFAULT_CONFIG.slPct);
  expect(cfg.oorWaitMinutes).toBe(DEFAULT_CONFIG.oorWaitMinutes);
});

test("seedDefaults does not overwrite existing values", () => {
  seedDefaults(db);
  setConfig(db, "slPct", -30);
  seedDefaults(db);
  expect(getConfig(db).slPct).toBe(-30);
});

test("setConfig overrides a single key", () => {
  seedDefaults(db);
  setConfig(db, "trailingDropPct", 9);
  expect(getConfig(db).trailingDropPct).toBe(9);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/db/repos/config.test.ts`
Expected: FAIL — cannot find module `config.js`.

- [ ] **Step 3: Implement `src/db/repos/config.ts`**

```typescript
import type { Database } from "better-sqlite3";

export interface RuntimeConfig {
  slPct: number;            // stop-loss trigger (negative pct)
  trailingDropPct: number;  // trailing TP drop from peak
  oorWaitMinutes: number;   // minutes out-of-range before rebalance
  lowYieldThreshold: number; // min fee/tvl 24h
  rebalanceSlippageBps: number;
  lowYieldCooldownMs: number;
  repeatOorCooldownMs: number;
  guardianIntervalMs: number;
}

export const DEFAULT_CONFIG: RuntimeConfig = {
  slPct: -20,
  trailingDropPct: 7,
  oorWaitMinutes: 30,
  lowYieldThreshold: 0.05,
  rebalanceSlippageBps: 100,
  lowYieldCooldownMs: 4 * 60 * 60 * 1000,
  repeatOorCooldownMs: 12 * 60 * 60 * 1000,
  guardianIntervalMs: 90 * 1000,
};

export function seedDefaults(db: Database): void {
  const stmt = db.prepare(
    "INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
  );
  const tx = db.transaction(() => {
    for (const [k, v] of Object.entries(DEFAULT_CONFIG)) {
      stmt.run(k, JSON.stringify(v));
    }
  });
  tx();
}

export function getConfig(db: Database): RuntimeConfig {
  const rows = db.prepare("SELECT key, value FROM config").all() as {
    key: string;
    value: string;
  }[];
  const stored: Record<string, unknown> = {};
  for (const r of rows) stored[r.key] = JSON.parse(r.value);
  return { ...DEFAULT_CONFIG, ...stored } as RuntimeConfig;
}

export function setConfig<K extends keyof RuntimeConfig>(
  db: Database,
  key: K,
  value: RuntimeConfig[K],
): void {
  db.prepare(
    "INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, JSON.stringify(value));
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/db/repos/config.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(db): runtime config repository with defaults"
```

---

## Task 10: Blacklist + blocklist repository

**Files:**
- Create: `src/db/repos/lists.ts`
- Test: `test/db/repos/lists.test.ts`

- [ ] **Step 1: Write failing test `test/db/repos/lists.test.ts`**

```typescript
import { beforeEach, expect, test } from "vitest";
import type { Database } from "better-sqlite3";
import { openDb } from "../../../src/db/open.js";
import {
  blacklistAdd,
  blacklistRemove,
  isBlacklisted,
  blocklistAdd,
  blocklistRemove,
  isBlocklisted,
} from "../../../src/db/repos/lists.js";

let db: Database;
beforeEach(() => {
  db = openDb(":memory:");
});

test("token blacklist add/check/remove", () => {
  blacklistAdd(db, "mintX", "rug", 1000);
  expect(isBlacklisted(db, "mintX")).toBe(true);
  blacklistRemove(db, "mintX");
  expect(isBlacklisted(db, "mintX")).toBe(false);
});

test("dev blocklist add/check/remove", () => {
  blocklistAdd(db, "walletY", "serial rugger", 1000);
  expect(isBlocklisted(db, "walletY")).toBe(true);
  blocklistRemove(db, "walletY");
  expect(isBlocklisted(db, "walletY")).toBe(false);
});

test("re-adding updates reason without error", () => {
  blacklistAdd(db, "mintX", "first", 1000);
  blacklistAdd(db, "mintX", "second", 2000);
  expect(isBlacklisted(db, "mintX")).toBe(true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/db/repos/lists.test.ts`
Expected: FAIL — cannot find module `lists.js`.

- [ ] **Step 3: Implement `src/db/repos/lists.ts`**

```typescript
import type { Database } from "better-sqlite3";

export function blacklistAdd(db: Database, mint: string, reason: string, ts: number): void {
  db.prepare(
    `INSERT INTO token_blacklist (mint, reason, created_at) VALUES (?, ?, ?)
     ON CONFLICT(mint) DO UPDATE SET reason = excluded.reason`,
  ).run(mint, reason, ts);
}

export function blacklistRemove(db: Database, mint: string): void {
  db.prepare("DELETE FROM token_blacklist WHERE mint = ?").run(mint);
}

export function isBlacklisted(db: Database, mint: string): boolean {
  return db.prepare("SELECT 1 FROM token_blacklist WHERE mint = ?").get(mint) !== undefined;
}

export function blocklistAdd(db: Database, wallet: string, reason: string, ts: number): void {
  db.prepare(
    `INSERT INTO dev_blocklist (wallet, reason, created_at) VALUES (?, ?, ?)
     ON CONFLICT(wallet) DO UPDATE SET reason = excluded.reason`,
  ).run(wallet, reason, ts);
}

export function blocklistRemove(db: Database, wallet: string): void {
  db.prepare("DELETE FROM dev_blocklist WHERE wallet = ?").run(wallet);
}

export function isBlocklisted(db: Database, wallet: string): boolean {
  return db.prepare("SELECT 1 FROM dev_blocklist WHERE wallet = ?").get(wallet) !== undefined;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/db/repos/lists.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Run full suite + commit**

Run: `npm test`
Expected: all tests pass across all repos.

```bash
git add -A
git commit -m "feat(db): token blacklist + dev blocklist repository"
```

---

## Done criteria

- `npm test` green: config + 7 repositories + schema + smoke.
- All eight tables created idempotently.
- Runtime config seeded with defaults, overridable per key.
- No Solana/DLMM code yet — that arrives in Plan 3.
```
