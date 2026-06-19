import type http from "node:http";
import type { Database } from "better-sqlite3";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ChainContext } from "./chain/context.js";
import { createChainContext } from "./chain/context.js";
import { loadEnv } from "./config/env.js";
import { openDb } from "./db/open.js";
import { seedDefaults } from "./db/repos/config.js";
import { getConfig } from "./db/repos/config.js";
import { createMutex, type Mutex } from "./guardian/mutex.js";
import { realGuardianDeps, type GuardianDeps } from "./guardian/deps.js";
import { makePaperDeps } from "./guardian/paper.js";
import { runGuardianCycle } from "./guardian/cycle.js";
import { reconcileOrphanedPositions } from "./guardian/reconcile.js";
import { startGuardian, type GuardianHandle } from "./guardian/scheduler.js";
import { buildTools } from "./mcp/tools.js";
import { registerTools, startMcpHttpServer } from "./mcp/server.js";

export interface StartDaemonOptions {
  ctx: ChainContext;
  db: Database;
  guardianDeps: GuardianDeps;
  mutex?: Mutex;
  intervalMs: number;
  /** When false (tests), skip binding the HTTP server. */
  serveHttp: boolean;
  port?: number;
  token?: string;
}

export interface DaemonHandle {
  guardian: GuardianHandle;
  httpServer?: http.Server;
  stop: () => void;
}

/**
 * Composition root: shares ONE mutex between the guardian loop and the MCP write
 * tools so harness writes and guardian actions never sign concurrently.
 */
export function startDaemon(opts: StartDaemonOptions): DaemonHandle {
  const mutex = opts.mutex ?? createMutex();
  const tc = { ctx: opts.ctx, db: opts.db, mutex };
  const tools = buildTools();

  const guardian = startGuardian({
    intervalMs: opts.intervalMs,
    cycle: () => runGuardianCycle(opts.ctx, opts.db, mutex, opts.guardianDeps, Date.now()),
  });

  let httpServer: http.Server | undefined;
  if (opts.serveHttp) {
    void startMcpHttpServer(
      () => {
        const server = new McpServer({ name: "maximus", version: "0.1.0" });
        registerTools(server, tc, tools);
        return server;
      },
      { port: opts.port ?? opts.ctx.env.MCP_PORT, token: opts.token ?? opts.ctx.env.MCP_AUTH_TOKEN },
    )
      .then((s) => {
        httpServer = s;
      })
      .catch((e) => {
        // eslint-disable-next-line no-console
        console.error("MCP HTTP server failed to start:", e);
      });
  }

  return {
    guardian,
    get httpServer() {
      return httpServer;
    },
    stop: () => {
      guardian.stop();
      httpServer?.close();
    },
  };
}

/** Production entrypoint: load env, open+seed DB, build real ctx+deps, run. */
export async function main(): Promise<void> {
  const env = loadEnv();
  const db = openDb(env.DB_PATH);
  seedDefaults(db);
  const ctx = await createChainContext(env);
  const cfg = getConfig(db);

  // Boot-time reconciliation: heal phantom positions left by a restart that
  // interrupted an executeDecision close (closed on-chain, DB write lost).
  try {
    const rec = await reconcileOrphanedPositions(ctx, db, Date.now());
    if (rec.closed.length > 0) {
      // eslint-disable-next-line no-console
      console.log(`reconcile: closed ${rec.closed.length} orphaned position(s): ${rec.closed.join(", ")}`);
    }
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error("reconcile failed (non-fatal):", e instanceof Error ? e.message : String(e));
  }

  const guardianDeps = env.PAPER ? makePaperDeps(realGuardianDeps(), db) : realGuardianDeps();
  startDaemon({
    ctx, db, guardianDeps,
    intervalMs: cfg.guardianIntervalMs, serveHttp: true,
  });
  // eslint-disable-next-line no-console
  console.log(`maximus daemon up — MCP on ${env.MCP_PORT}, guardian every ${cfg.guardianIntervalMs}ms, DRY_RUN=${env.DRY_RUN}, PAPER=${env.PAPER}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void main();
}
