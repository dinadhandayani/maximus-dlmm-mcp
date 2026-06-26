import Database from "better-sqlite3";
import { buildTools } from "../src/mcp/tools.js";

async function testAll() {
  console.log("Starting MCP Tools test...");
  
  // Minimal mock DB for getConfig
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO config (key, value) VALUES ('minEntryVol1hUsd', '2000');
    INSERT INTO config (key, value) VALUES ('minEntryVol24hUsd', '50000');
    INSERT INTO config (key, value) VALUES ('minEntryDailyYieldPct', '10');
    INSERT INTO config (key, value) VALUES ('triggerTimeframe', '1h');
  `);

  const mockCtx = {
    fetchImpl: fetch,
    dryRun: true,
    paper: true,
  } as any;

  const mockMutex = {
    runExclusive: async (cb: any) => cb()
  } as any;

  const tools = buildTools();

  // Test get_config
  try {
    const configRes = await tools.get_config.handler({ db, ctx: mockCtx, mutex: mockMutex }, {});
    console.log("✅ get_config:", JSON.stringify(configRes).substring(0, 50) + "...");
  } catch (e) {
    console.error("❌ get_config failed:", e);
  }

  // Test evaluate_token_security (the new one)
  try {
    const wifMint = "EKpQGSJtjMFqKZ9KQanUKAbzi5fjB5Zc9p12pXbVBgvY"; // WIF
    const secRes = await tools.evaluate_token_security.handler({ db, ctx: mockCtx, mutex: mockMutex }, { mint: wifMint });
    console.log("✅ evaluate_token_security (WIF):", JSON.stringify(secRes).substring(0, 100) + "...");
  } catch (e) {
    console.error("❌ evaluate_token_security failed:", e);
  }

  // Test evaluate_smart_money
  try {
    const wifMint = "EKpQGSJtjMFqKZ9KQanUKAbzi5fjB5Zc9p12pXbVBgvY";
    const smRes = await tools.evaluate_smart_money.handler({ db, ctx: mockCtx, mutex: mockMutex }, { mint: wifMint });
    console.log("✅ evaluate_smart_money (WIF):", JSON.stringify(smRes).substring(0, 100) + "...");
  } catch (e) {
    console.error("❌ evaluate_smart_money failed:", e);
  }

  console.log("Finished MCP Tools test.");
}

testAll().catch(console.error);
