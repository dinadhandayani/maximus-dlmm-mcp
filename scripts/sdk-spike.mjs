// Proves @meteora-ag/dlmm imports and exposes the surface we depend on.
// Run: node scripts/sdk-spike.mjs
const mod = await import("@meteora-ag/dlmm");
const DLMM = mod.default;
const checks = {
  default_is_fn: typeof DLMM === "function" || typeof DLMM === "object",
  has_create: typeof DLMM?.create === "function",
  has_getAllLbPairPositionsByUser: typeof DLMM?.getAllLbPairPositionsByUser === "function",
  StrategyType: typeof mod.StrategyType === "object" && "Spot" in mod.StrategyType,
  getBinIdFromPrice: typeof DLMM?.getBinIdFromPrice === "function",
  getPriceOfBinByBinId: typeof mod.getPriceOfBinByBinId === "function",
};
console.log(JSON.stringify(checks, null, 2));
const allOk = Object.values(checks).every(Boolean);
if (!allOk) {
  console.error("SDK SURFACE MISMATCH — some expected exports are missing.");
  process.exit(1);
}
console.log("SDK import OK");
