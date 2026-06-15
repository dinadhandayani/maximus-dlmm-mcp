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
