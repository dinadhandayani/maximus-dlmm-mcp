import { expect, test } from "vitest";
import { parseEnv } from "../../src/config/env.js";

test("parses a valid env with defaults", () => {
  const env = parseEnv({
    WALLET_PRIVATE_KEY: "abc",
    RPC_URL: "https://rpc.example",
    MCP_AUTH_TOKEN: "tok",
  });
  expect(env.MCP_PORT).toBe(8080);
  expect(env.DRY_RUN).toBe(true);
  expect(env.DB_PATH).toBe("./maximus.db");
  expect(env.LOG_LEVEL).toBe("info");
});

test("DRY_RUN false only when string is 'false'", () => {
  expect(parseEnv({ WALLET_PRIVATE_KEY: "a", RPC_URL: "u", MCP_AUTH_TOKEN: "t", DRY_RUN: "false" }).DRY_RUN).toBe(false);
  expect(parseEnv({ WALLET_PRIVATE_KEY: "a", RPC_URL: "u", MCP_AUTH_TOKEN: "t", DRY_RUN: "true" }).DRY_RUN).toBe(true);
});

test("throws when required secret missing", () => {
  expect(() => parseEnv({ RPC_URL: "u", MCP_AUTH_TOKEN: "t" })).toThrow();
});

test("DRY_RUN rejects invalid values (fail-safe, no silent live mode)", () => {
  expect(() => parseEnv({ WALLET_PRIVATE_KEY: "a", RPC_URL: "u", MCP_AUTH_TOKEN: "t", DRY_RUN: "1" })).toThrow();
  expect(() => parseEnv({ WALLET_PRIVATE_KEY: "a", RPC_URL: "u", MCP_AUTH_TOKEN: "t", DRY_RUN: "ture" })).toThrow();
});

test("DRY_RUN absent defaults to true", () => {
  expect(parseEnv({ WALLET_PRIVATE_KEY: "a", RPC_URL: "u", MCP_AUTH_TOKEN: "t" }).DRY_RUN).toBe(true);
});

test("rejects placeholder MCP_AUTH_TOKEN", () => {
  expect(() => parseEnv({ WALLET_PRIVATE_KEY: "a", RPC_URL: "u", MCP_AUTH_TOKEN: "change-me" })).toThrow();
  expect(() => parseEnv({ WALLET_PRIVATE_KEY: "a", RPC_URL: "u", MCP_AUTH_TOKEN: "strong-random-token-123" })).not.toThrow();
});
