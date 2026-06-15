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

/** Swap a token via Jupiter v2 (order -> sign -> execute). Honors ctx.dryRun. */
export async function swapToken(ctx: ChainContext, args: SwapArgs): Promise<SwapResult> {
  const inputMint = normalizeMint(args.inputMint);
  const outputMint = normalizeMint(args.outputMint);

  if (ctx.dryRun) {
    return { success: true, dryRun: true, amountIn: args.amount };
  }

  try {
    let decimals = 9;
    if (inputMint !== SOL_MINT) {
      const info = await ctx.connection.getParsedAccountInfo(new PublicKey(inputMint));
      const parsed = (info.value?.data as { parsed?: { info?: { decimals?: number } } } | undefined)?.parsed;
      decimals = parsed?.info?.decimals ?? 9;
    }
    const amountStr = Math.floor(args.amount * 10 ** decimals).toString();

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

    const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, "base64"));
    tx.sign([ctx.wallet]);
    const signedTransaction = Buffer.from(tx.serialize()).toString("base64");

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
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}
