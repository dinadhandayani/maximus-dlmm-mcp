import { expect, test } from "vitest";
import { realGuardianDeps } from "../../src/guardian/deps.js";

test("realGuardianDeps wires the real chain + screening fns", () => {
  const d = realGuardianDeps();
  expect(typeof d.getOnChainPositions).toBe("function");
  expect(typeof d.getActiveBin).toBe("function");
  expect(typeof d.getPoolFeePerTvl24h).toBe("function");
  expect(typeof d.closePosition).toBe("function");
  expect(typeof d.deployPosition).toBe("function");
  expect(typeof d.getWalletBalances).toBe("function");
});
