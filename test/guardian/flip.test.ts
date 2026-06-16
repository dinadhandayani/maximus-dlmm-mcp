import { expect, test } from "vitest";
import { evaluateFlip } from "../../src/guardian/flip.js";

test("sol-leg flips to token when active falls below the range", () => {
  expect(evaluateFlip({ leg: "sol", inRange: false, activeBin: 80, lowerBin: 90, upperBin: 100 })).toBe("FLIP_TO_TOKEN");
});
test("sol-leg holds while in range or above", () => {
  expect(evaluateFlip({ leg: "sol", inRange: true, activeBin: 95, lowerBin: 90, upperBin: 100 })).toBe("HOLD");
  expect(evaluateFlip({ leg: "sol", inRange: false, activeBin: 120, lowerBin: 90, upperBin: 100 })).toBe("HOLD");
});
test("token-leg flips to sol when active rises above the range", () => {
  expect(evaluateFlip({ leg: "token", inRange: false, activeBin: 130, lowerBin: 100, upperBin: 120 })).toBe("FLIP_TO_SOL");
});
test("token-leg holds while in range or below", () => {
  expect(evaluateFlip({ leg: "token", inRange: true, activeBin: 110, lowerBin: 100, upperBin: 120 })).toBe("HOLD");
  expect(evaluateFlip({ leg: "token", inRange: false, activeBin: 90, lowerBin: 100, upperBin: 120 })).toBe("HOLD");
});
