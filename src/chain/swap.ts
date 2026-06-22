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
  const tag = `[swap] ${inputMint.slice(0, 6)}→${outputMint.slice(0, 6)} amount=${args.amount}`;

  if (ctx.dryRun) {
    return { success: true, dryRun: true, amountIn: args.amount };
  }

  try {
    console.log(`${tag} starting`);
    let decimals = 9;
    if (inputMint !== SOL_MINT) {
      const info = await ctx.connection.getParsedAccountInfo(new PublicKey(inputMint));
      const parsed = (info.value?.data as { parsed?: { info?: { decimals?: number } } } | undefined)?.parsed;
      decimals = parsed?.info?.decimals ?? 9;
    }
    const amountStr = Math.floor(args.amount * 10 ** decimals).toString();
    console.log(`${tag} decimals=${decimals} amountStr=${amountStr} hasJupKey=${Boolean(ctx.env.JUPITER_API_KEY)}`);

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
    // api.jup.ag is the Pro host and REQUIRES an x-api-key (401 without). Fall
    // back to the free lite-api.jup.ag host when no key is configured.
    const jupHost = ctx.env.JUPITER_API_KEY ? "https://api.jup.ag" : "https://lite-api.jup.ag";
    if (ctx.env.JUPITER_API_KEY) headers["x-api-key"] = ctx.env.JUPITER_API_KEY;
    console.log(`${tag} host=${jupHost}`);

    const orderRes = await ctx.fetchImpl(`${jupHost}/swap/v2/order?${params.toString()}`, { headers });
    if (!orderRes.ok) {
      let body = ""; try { body = JSON.stringify(await orderRes.json()); } catch { /* non-JSON */ }
      console.error(`${tag} order http ${orderRes.status} ${body.slice(0, 300)}`);
      return { success: false, error: `jupiter order http ${orderRes.status}` };
    }
    const order = (await orderRes.json()) as {
      transaction?: string;
      requestId?: string;
      errorCode?: string;
      errorMessage?: string;
    };
    if (order.errorCode || order.errorMessage || !order.transaction || !order.requestId) {
      console.error(`${tag} order failed: code=${order.errorCode ?? "-"} msg=${order.errorMessage ?? "-"} hasTx=${Boolean(order.transaction)} hasReqId=${Boolean(order.requestId)}`);
      return { success: false, error: order.errorMessage ?? order.errorCode ?? "jupiter order failed" };
    }
    console.log(`${tag} order ok, signing + executing`);

    const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, "base64"));
    tx.sign([ctx.wallet]);
    const signedTransaction = Buffer.from(tx.serialize()).toString("base64");

    const execRes = await ctx.fetchImpl(`${jupHost}/swap/v2/execute`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ signedTransaction, requestId: order.requestId }),
    });
    if (!execRes.ok) {
      let body = ""; try { body = JSON.stringify(await execRes.json()); } catch { /* non-JSON */ }
      console.error(`${tag} execute http ${execRes.status} ${body.slice(0, 300)}`);
      return { success: false, error: `jupiter execute http ${execRes.status}` };
    }
    const result = (await execRes.json()) as {
      status?: string;
      signature?: string;
      error?: string;
      code?: string | number;
      inputAmountResult?: number;
      outputAmountResult?: number;
    };
    // Jupiter /execute success: `code === 0` (numeric; negative = error) per the
    // Order & Execute docs, with `status: "Success"` as the string indicator.
    // The on-chain tx may already be confirmed even when status parsing is off,
    // so treat code 0 OR status "Success" as success — but always require a
    // signature. (A prior check demanded `status === "Succeeded"`, which the real
    // API never returns — every live swap was misreported as failed.)
    const codeOk = result.code !== undefined && Number(result.code) === 0;
    const statusOk = typeof result.status === "string" && result.status.toLowerCase() === "success";
    if (!(codeOk || statusOk) || !result.signature) {
      console.error(`${tag} execute not succeeded: status=${result.status ?? "?"} code=${result.code ?? "-"} error=${result.error ?? "-"} sig=${result.signature ?? "-"}`);
      return { success: false, error: `swap status ${result.status ?? "unknown"}${result.error ? ` (${result.error})` : ""}` };
    }
    console.log(`${tag} SUCCEEDED sig=${result.signature} out=${result.outputAmountResult}`);
    return {
      success: true,
      tx: result.signature,
      amountIn: result.inputAmountResult,
      amountOut: result.outputAmountResult,
    };
  } catch (e) {
    console.error(`${tag} threw: ${e instanceof Error ? e.stack || e.message : String(e)}`);
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}
