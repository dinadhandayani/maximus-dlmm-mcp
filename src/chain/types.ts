import type { Connection, PublicKey } from "@solana/web3.js";

/** Anything BN-like: we only ever read it as a string then Number() it. */
export interface BNLike {
  toString(): string;
}

/** The raw active-bin shape returned by pool.getActiveBin(). */
export interface ActiveBinRaw {
  binId: number;
  price: BNLike | string | number;
}

/** The slice of a DLMM pool instance we read in this plan. */
export interface DlmmPool {
  lbPair: {
    binStep: number;
    tokenXMint: { toString(): string };
    tokenYMint: { toString(): string };
    activeId?: number;
    publicKey?: { toString(): string };
  };
  getActiveBin(): Promise<ActiveBinRaw>;
  fromPricePerLamport(price: number): number;
}

/** Per-position on-chain data inside an lb-pair positions entry. */
export interface PositionDataRaw {
  lowerBinId: number;
  upperBinId: number;
  totalXAmount: BNLike;
  totalYAmount: BNLike;
  feeX: BNLike;
  feeY: BNLike;
}

/** One lb-pair's positions for a user (value of the map from getAllLbPairPositionsByUser). */
export interface LbPairPositions {
  lbPair: { activeId: number; binStep: number };
  tokenX: { mint: { address: { toString(): string }; decimals: number } };
  tokenY: { mint: { address: { toString(): string }; decimals: number } };
  lbPairPositionsData: Array<{
    publicKey: { toString(): string };
    positionData: PositionDataRaw;
  }>;
}

/** The slice of the @meteora-ag/dlmm module we depend on. */
export interface DlmmSdk {
  DLMM: {
    create(connection: Connection, pool: PublicKey): Promise<DlmmPool>;
    getAllLbPairPositionsByUser(
      connection: Connection,
      user: PublicKey,
    ): Promise<Map<string, LbPairPositions>>;
  };
  StrategyType: Record<string, number>;
  getBinIdFromPrice(price: number, binStep: number, roundDown: boolean): number;
  getPriceOfBinByBinId(binId: number, binStep: number): BNLike;
}

// ─── Chain domain types (our shapes, returned to callers) ───

export interface ActiveBin {
  binId: number;
  price: number; // human price of token X in token Y (SOL)
}

export interface TokenBalance {
  mint: string;
  amount: number; // UI amount
  decimals: number | null;
  usd: number | null;
}

export interface WalletBalances {
  wallet: string;
  solBalance: number;
  tokens: TokenBalance[];
}

export interface OnChainPosition {
  position: string;
  pool: string;
  baseMint: string;
  lowerBin: number;
  upperBin: number;
  activeBin: number;
  inRange: boolean;
  baseAmount: number; // UI amount of token X
  quoteAmount: number; // UI amount of token Y (SOL)
  unclaimedFeeBase: number;
  unclaimedFeeQuote: number;
  currentValueSol: number; // quoteAmount + baseAmount * activeBinPriceInSol
}
