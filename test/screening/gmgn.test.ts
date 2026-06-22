import { afterEach, expect, test } from "vitest";
import {
  batchGmgnTokenData,
  getGmgnTokenDataSafe,
  normalizeGmgn,
  _resetGmgnResolver,
  _setGmgnPath,
} from "../../src/screening/gmgn.js";

afterEach(() => _resetGmgnResolver());

// ── Path resolution (the bug this fix targets) ──

test("GMGN_CLI_PATH unset → enrichment disabled, batch returns empty without spawning", async () => {
  _setGmgnPath(null); // simulate "unset" resolved state
  const out = await batchGmgnTokenData(["MintA", "MintB", "MintC"]);
  expect(out.size).toBe(0);
});

test("GMGN disabled → getGmgnTokenDataSafe returns EMPTY_GMGN (rugRisk=1, no throw)", async () => {
  _setGmgnPath(null);
  const data = await getGmgnTokenDataSafe("MintA");
  expect(data.rugRisk).toBe(1);
  expect(data.smartMoney).toBe(0);
  expect(data.renounced).toBe(false);
});

test("GMGN_CLI_PATH set-but-missing → resolves null (disabled), no silent spawn", async () => {
  // Point at a path that does not exist. The resolver should catch it and
  // disable, rather than spawning a non-existent file (the original bug).
  _resetGmgnResolver();
  const out = await batchGmgnTokenData(["MintA"], { GMGN_CLI_PATH: "/definitely/does/not/exist/gmgn.js" });
  expect(out.size).toBe(0);
});

// ── normalizeGmgn (pure mapping) ──

test("normalizeGmgn maps raw fields and computes rugRisk from concentration + renouncement", () => {
  const out = normalizeGmgn({
    address: "MintA",
    migration_market_cap: 1_000_000,
    liquidity: "50000",
    stat: { holder_count: 800 },
    dev: { top_10_holder_rate: "0.7", creator_token_status: "creator_close" },
    wallet_tags_stat: { smart_wallets: 3, renowned_wallets: 1 },
    link: { twitter_username: "foo", website: "https://foo.xyz" },
    price: { price: "0.0012", price_24h: "0.001" },
  });
  expect(out.mcap).toBe(1_000_000);
  expect(out.holders).toBe(800);
  expect(out.smartMoney).toBe(3);
  expect(out.kol).toBe(1);
  expect(out.renounced).toBe(true);
  expect(out.devHolderPct).toBe(0.7);
  // renounced (-0.2) + concentrated >0.5 (+0.3) over base 0.5 → 0.6
  expect(out.rugRisk).toBeCloseTo(0.6);
  expect(out.priceChange24h).toBeCloseTo(20); // (0.0012-0.001)/0.001 * 100
  expect(out.twitter).toBe("foo");
});

test("normalizeGmgn: high concentration without renouncement → higher rugRisk", () => {
  const out = normalizeGmgn({ dev: { top_10_holder_rate: "0.9" } });
  // base 0.5 + 0.3 (concentrated), no renouncement
  expect(out.rugRisk).toBeCloseTo(0.8);
});

test("normalizeGmgn: missing/invalid numeric fields → 0, never NaN", () => {
  const out = normalizeGmgn({ address: "X", liquidity: "not-a-number", stat: {} });
  expect(out.mcap).toBe(0);
  expect(out.liquidity).toBe(0);
  expect(out.holders).toBe(0);
  expect(Number.isFinite(out.rugRisk)).toBe(true);
});
