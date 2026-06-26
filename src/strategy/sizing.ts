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

export interface GuardResult {
  ok: boolean;
  reason?: string;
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
