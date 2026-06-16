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
    getBinArrayIndexesCoverage: () => [],
    getBinArrayKeysCoverage: () => [],
    BIN_ARRAY_FEE: 0.071,
  } as unknown as DlmmSdk;
  return {
    connection: {} as unknown as Connection,
    wallet,
    walletAddress: wallet.publicKey.toString(),
    sdk: noopSdk,
    env,
    dryRun: true,
    paper: false,
    fetchImpl: (async () => {
      throw new Error("fetchImpl not stubbed");
    }) as unknown as typeof fetch,
    sendTx: (async () => {
      throw new Error("sendTx not stubbed");
    }) as ChainContext["sendTx"],
    ...overrides,
  };
}
