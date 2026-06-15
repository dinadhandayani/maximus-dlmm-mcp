import { beforeEach, expect, test, vi } from "vitest";
import type { Database } from "better-sqlite3";

const events: string[] = [];
vi.mock("../../src/chain/deploy.js", () => ({
  deployPosition: vi.fn(async () => {
    events.push("start");
    await new Promise((r) => setTimeout(r, 20));
    events.push("end");
    return { success: true, position: undefined }; // no DB insert (keeps it simple)
  }),
}));

import { openDb } from "../../src/db/open.js";
import { seedDefaults } from "../../src/db/repos/config.js";
import { buildTools } from "../../src/mcp/tools.js";
import { createMutex } from "../../src/guardian/mutex.js";
import { makeTestContext } from "../helpers/chain.js";

let db: Database;
beforeEach(() => { db = openDb(":memory:"); seedDefaults(db); events.length = 0; });

test("two concurrent deploy_position calls serialize (no interleave) via the shared mutex", async () => {
  const tools = buildTools();
  const tc = {
    ctx: makeTestContext({
      dryRun: false,
      connection: { getBalance: async () => 100_000_000_000, getParsedTokenAccountsByOwner: async () => ({ value: [] }) } as any,
    }),
    db,
    mutex: createMutex(),
  };
  const args = { poolAddress: "PoolA", baseMint: "MintX", strategy: "spot", amountSol: 1, binsBelow: 10, binsAbove: 10, mcap: 5_000_000 };
  await Promise.all([
    tools.deploy_position.handler(tc, { ...args }),
    tools.deploy_position.handler(tc, { ...args }),
  ]);
  // serialized → start,end,start,end (NOT start,start,end,end)
  expect(events).toEqual(["start", "end", "start", "end"]);
});
