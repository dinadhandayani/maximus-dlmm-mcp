import { expect, test } from "vitest";
import { checkBearer } from "../../src/mcp/auth.js";

test("accepts the exact bearer token", () => {
  expect(checkBearer("Bearer secret123", "secret123")).toBe(true);
});

test("rejects missing, malformed, or wrong token", () => {
  expect(checkBearer(undefined, "secret123")).toBe(false);
  expect(checkBearer("secret123", "secret123")).toBe(false);
  expect(checkBearer("Bearer wrong", "secret123")).toBe(false);
  expect(checkBearer("Bearer ", "secret123")).toBe(false);
});

test("rejects when server token is empty (misconfig)", () => {
  expect(checkBearer("Bearer ", "")).toBe(false);
  expect(checkBearer("Bearer anything", "")).toBe(false);
});
