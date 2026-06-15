import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { startGuardian } from "../../src/guardian/scheduler.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test("runs the cycle on the interval and stop() halts it", async () => {
  const cycle = vi.fn(async () => {});
  const handle = startGuardian({ intervalMs: 1000, cycle });
  expect(cycle).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(cycle).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect(cycle).toHaveBeenCalledTimes(3);
  handle.stop();
  await vi.advanceTimersByTimeAsync(5000);
  expect(cycle).toHaveBeenCalledTimes(3);
});

test("does not overlap: a slow cycle is not re-entered", async () => {
  let active = 0;
  let maxConcurrent = 0;
  const cycle = vi.fn(async () => {
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    await new Promise((r) => setTimeout(r, 2500));
    active -= 1;
  });
  const handle = startGuardian({ intervalMs: 1000, cycle });
  await vi.advanceTimersByTimeAsync(5000);
  handle.stop();
  expect(maxConcurrent).toBe(1);
});

test("a throwing cycle does not stop the loop", async () => {
  let n = 0;
  const cycle = vi.fn(async () => {
    n += 1;
    if (n === 1) throw new Error("boom");
  });
  const handle = startGuardian({ intervalMs: 1000, cycle });
  await vi.advanceTimersByTimeAsync(1000);
  handle.stop();
  expect(cycle).toHaveBeenCalledTimes(2);
});
