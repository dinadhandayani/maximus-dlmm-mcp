import type { RuntimeConfig, SizingMode } from "../db/repos/config.js";

export type { SizingMode };

/** The slice of runtime config the sizing logic reads. */
export type SizingConfig = Pick<
  RuntimeConfig,
  | "sizingMode"
  | "baseSizeSol"
  | "compoundFraction"
  | "stage2MinSol"
  | "stage3MinSol"
  | "maxWalletFraction"
  | "lowMcapThreshold"
  | "lowMcapMaxSol"
  | "maxPositionSol"
>;

export interface SizingSuggestion {
  stage: number;
  mode: SizingMode;
  perPositionSol: number;
  walletSol: number;
}

export interface GuardResult {
  ok: boolean;
  reason?: string;
}

/** Advisory per-position size for the wallet + mode. Flat = fixed base; compound =
 *  a fraction of the bankroll. Always clamped to walletSol * maxWalletFraction. */
export function suggestSizing(walletSol: number, cfg: SizingConfig): SizingSuggestion {
  if (!Number.isFinite(walletSol)) {
    return { stage: 1, mode: cfg.sizingMode, perPositionSol: 0, walletSol: 0 };
  }
  const stage = walletSol >= cfg.stage3MinSol ? 3 : walletSol >= cfg.stage2MinSol ? 2 : 1;
  const raw = cfg.sizingMode === "compound" ? walletSol * cfg.compoundFraction : cfg.baseSizeSol;
  const perPositionSol = Math.min(raw, walletSol * cfg.maxWalletFraction);
  return { stage, mode: cfg.sizingMode, perPositionSol, walletSol };
}

/** The hard size guardrail deploy_position enforces. First failing check wins. */
export function sizingGuard(amountSol: number, mcap: number, walletSol: number, cfg: SizingConfig): GuardResult {
  if (amountSol <= 0 || !Number.isFinite(amountSol)) return { ok: false, reason: "amount must be positive and finite" };
  if (!Number.isFinite(mcap)) return { ok: false, reason: "mcap must be finite" };
  if (amountSol > walletSol) return { ok: false, reason: "exceeds wallet balance" };
  if (amountSol > walletSol * cfg.maxWalletFraction)
    return { ok: false, reason: `exceeds maxWalletFraction (${cfg.maxWalletFraction})` };
  if (mcap < cfg.lowMcapThreshold && amountSol > cfg.lowMcapMaxSol)
    return { ok: false, reason: `low-mcap cap: <= ${cfg.lowMcapMaxSol} SOL under ${cfg.lowMcapThreshold} mcap` };
  if (amountSol > cfg.maxPositionSol) return { ok: false, reason: `exceeds maxPositionSol (${cfg.maxPositionSol})` };
  return { ok: true };
}
