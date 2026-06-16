import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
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
  /** True when transactions must NOT be signed (dry-run OR paper). */
  dryRun: boolean;
  /** True in paper-trading mode: don't sign, but DO persist + simulate state. */
  paper: boolean;
  fetchImpl: typeof fetch;
  /** Sign+send+confirm a transaction. Injected as a fake in tests. */
  sendTx: (tx: Transaction, signers: Keypair[]) => Promise<string>;
}

/** Whether DB state should be written this run: live always; paper yes (with
 *  simulated values); pure dry-run no. Centralizes the gating so deploy/close/
 *  flip/executor agree. */
export function persistsState(ctx: { dryRun: boolean; paper: boolean }): boolean {
  return !ctx.dryRun || ctx.paper;
}

export interface CreateChainContextOptions {
  sdkLoader?: () => Promise<DlmmSdk>;
  fetchImpl?: typeof fetch;
  connection?: Connection;
  sendTx?: (tx: Transaction, signers: Keypair[]) => Promise<string>;
}

/**
 * Dynamic-import the real @meteora-ag/dlmm and adapt it to our DlmmSdk shape.
 * NOTE (verified against SDK 1.9.10): `getBinIdFromPrice` is a STATIC method on
 * the DLMM class (`mod.default.getBinIdFromPrice`); `getPriceOfBinByBinId` is a
 * top-level named export (`mod.getPriceOfBinByBinId`). This asymmetry is real.
 */
async function loadRealSdk(): Promise<DlmmSdk> {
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
  return {
    DLMM: mod.default,
    StrategyType: mod.StrategyType,
    getBinIdFromPrice: mod.default.getBinIdFromPrice,
    getPriceOfBinByBinId: mod.getPriceOfBinByBinId,
    getBinArrayIndexesCoverage: mod.getBinArrayIndexesCoverage ?? mod.default.getBinArrayIndexesCoverage,
    getBinArrayKeysCoverage: mod.getBinArrayKeysCoverage ?? mod.default.getBinArrayKeysCoverage,
    BIN_ARRAY_FEE: mod.BIN_ARRAY_FEE ?? 0.071,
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
    dryRun: env.DRY_RUN || env.PAPER, // paper never signs
    paper: env.PAPER,
    fetchImpl: opts.fetchImpl ?? fetch,
    sendTx:
      opts.sendTx ?? ((tx, signers) => sendAndConfirmTransaction(connection, tx, signers)),
  };
}

export { PublicKey };
