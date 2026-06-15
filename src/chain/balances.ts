import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import type { ChainContext } from "./context.js";
import { SOL_MINT } from "./context.js";
import type { TokenBalance, WalletBalances } from "./types.js";

const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

interface HeliusBalance {
  mint: string;
  symbol?: string;
  balance: number;
  pricePerToken?: number;
  usdValue?: number;
}

/** Fetch SOL + SPL balances. Uses Helius when HELIUS_API_KEY is set, else plain RPC. */
export async function getWalletBalances(ctx: ChainContext): Promise<WalletBalances> {
  if (ctx.env.HELIUS_API_KEY) {
    return heliusBalances(ctx, ctx.env.HELIUS_API_KEY);
  }
  return rpcBalances(ctx);
}

async function heliusBalances(ctx: ChainContext, apiKey: string): Promise<WalletBalances> {
  const url = `https://api.helius.xyz/v1/wallet/${ctx.walletAddress}/balances?api-key=${apiKey}`;
  const res = await ctx.fetchImpl(url);
  if (!res.ok) {
    return rpcBalances(ctx);
  }
  const body = (await res.json()) as { balances?: HeliusBalance[] };
  const balances = body.balances ?? [];
  let solBalance = 0;
  const tokens: TokenBalance[] = [];
  for (const b of balances) {
    if (b.mint === SOL_MINT || b.symbol === "SOL") {
      solBalance = b.balance;
      continue;
    }
    tokens.push({
      mint: b.mint,
      amount: b.balance,
      decimals: null,
      usd: b.usdValue ?? null,
    });
  }
  return { wallet: ctx.walletAddress, solBalance, tokens };
}

async function rpcBalances(ctx: ChainContext): Promise<WalletBalances> {
  const owner = new PublicKey(ctx.walletAddress);
  const lamports = await ctx.connection.getBalance(owner);
  const parsed = await ctx.connection.getParsedTokenAccountsByOwner(owner, {
    programId: TOKEN_PROGRAM_ID,
  });
  const tokens: TokenBalance[] = [];
  for (const acc of parsed.value) {
    const info = (acc.account.data as { parsed: { info: { mint: string; tokenAmount: { uiAmount: number | null; decimals: number } } } }).parsed.info;
    const amount = info.tokenAmount.uiAmount ?? 0;
    if (amount === 0) continue;
    tokens.push({ mint: info.mint, amount, decimals: info.tokenAmount.decimals, usd: null });
  }
  return { wallet: ctx.walletAddress, solBalance: lamports / LAMPORTS_PER_SOL, tokens };
}
