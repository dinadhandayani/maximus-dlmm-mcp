import { exec } from "child_process";
import { promisify } from "util";

const execAsync = promisify(exec);

export interface SecurityResult {
  isSafe: boolean;
  reasons: string[];
  metrics: {
    isHoneypot: boolean;
    rugRatio: number;
    isOpenSource: boolean;
    liquidity: number;
    top10HolderRate: number;
    creatorHold: boolean;
    botHoldersRate: number;
  };
}

/**
 * Wraps gmgn-cli to evaluate token security deterministically.
 */
export async function evaluateTokenSecurity(mint: string): Promise<SecurityResult> {
  const reasons: string[] = [];
  let isSafe = true;

  try {
    // 1. Fetch token security
    const securityCmd = `gmgn-cli token security --chain sol --address ${mint} --raw`;
    const securityOutput = await execAsync(securityCmd);
    const securityData = JSON.parse(securityOutput.stdout.trim());

    // 2. Fetch token info (for liquidity)
    const infoCmd = `gmgn-cli token info --chain sol --address ${mint} --raw`;
    const infoOutput = await execAsync(infoCmd);
    const infoData = JSON.parse(infoOutput.stdout.trim());

    const isHoneypot = securityData.is_honeypot === "yes" || securityData.is_honeypot === true;
    const rugRatio = Number(securityData.rug_ratio) || 0;
    const isOpenSource = securityData.open_source === "yes" || securityData.open_source === true;
    const top10HolderRate = Number(securityData.top_10_holder_rate) || 0;
    const creatorHold = securityData.creator_token_status === "creator_hold";
    
    // Jupiter vs GMGN bot holder scale mismatch handling
    const botHoldersRate = Number(securityData.bot_holders_rate ?? securityData.bot_holders_pct) || 0;
    const liquidity = Number(infoData.liquidity) || 0;

    if (isHoneypot) {
      isSafe = false;
      reasons.push("Token is marked as a honeypot.");
    }
    if (rugRatio > 0.3) {
      isSafe = false;
      reasons.push(`Rug ratio is too high (${rugRatio.toFixed(2)} > 0.3).`);
    }
    if (!isOpenSource) {
      isSafe = false;
      reasons.push("Contract is not open source.");
    }
    if (liquidity < 20000) {
      isSafe = false;
      reasons.push(`Liquidity is too low ($${liquidity} < $20,000).`);
    }
    if (top10HolderRate > 0.5) {
      isSafe = false;
      reasons.push(`Top 10 holders own too much (${(top10HolderRate * 100).toFixed(1)}% > 50%).`);
    }
    if (creatorHold) {
      isSafe = false;
      reasons.push("Creator is still holding the token.");
    }
    if (botHoldersRate > 0.15) {
      isSafe = false;
      reasons.push(`Bot holders rate is too high (${(botHoldersRate * 100).toFixed(1)}% > 15%).`);
    }

    return {
      isSafe,
      reasons,
      metrics: {
        isHoneypot,
        rugRatio,
        isOpenSource,
        liquidity,
        top10HolderRate,
        creatorHold,
        botHoldersRate
      }
    };
  } catch (error) {
    return {
      isSafe: false,
      reasons: [`Failed to evaluate token security: ${error instanceof Error ? error.message : String(error)}`],
      metrics: {
        isHoneypot: true,
        rugRatio: 1,
        isOpenSource: false,
        liquidity: 0,
        top10HolderRate: 1,
        creatorHold: true,
        botHoldersRate: 1
      }
    };
  }
}

export interface SmartMoneyResult {
  activeCount: number;
  totalChecked: number;
  exitRate: number;
  advisoryTiers: string;
  reasons: string[];
}

/**
 * Wraps gmgn-cli to evaluate smart money holders deterministically.
 */
export async function evaluateSmartMoney(mint: string): Promise<SmartMoneyResult> {
  const reasons: string[] = [];

  try {
    const cmd = `gmgn-cli token holders --chain sol --address ${mint} --tag smart_degen --limit 20 --raw`;
    const output = await execAsync(cmd);
    const data = JSON.parse(output.stdout.trim());
    const holders = Array.isArray(data) ? data : (data.data || []);

    let activeCount = 0;
    const totalChecked = holders.length;

    for (const h of holders) {
      const isHolding = Number(h.amount_cur) > 0;
      if (isHolding) {
        activeCount++;
      }
    }

    const exitRate = totalChecked > 0 ? (totalChecked - activeCount) / totalChecked : 1;

    let advisoryTiers = "normal";
    if (activeCount >= 3) {
      advisoryTiers = "normal_deploy";
    } else if (activeCount >= 1) {
      advisoryTiers = "conservative";
      reasons.push("Only 1-2 active smart money holders. Use slightly more conservative bins.");
    } else {
      advisoryTiers = "high_risk";
      reasons.push("0 active smart money holders. Deploy only if fundamentals are very strong.");
    }

    if (exitRate >= 0.7) {
      reasons.push(`High distribution risk: Smart money exit rate is ${(exitRate * 100).toFixed(0)}%.`);
    }

    return {
      activeCount,
      totalChecked,
      exitRate,
      advisoryTiers,
      reasons
    };
  } catch (error) {
    return {
      activeCount: 0,
      totalChecked: 0,
      exitRate: 1,
      advisoryTiers: "error",
      reasons: [`Failed to evaluate smart money: ${error instanceof Error ? error.message : String(error)}`]
    };
  }
}
