import { expect, test } from "vitest";
import { createMutex } from "../../src/guardian/mutex.js";

test("runExclusive serializes overlapping tasks (no interleave)", async () => {
  const m = createMutex();
  const log: string[] = [];
  const task = (id: string) =>
    m.runExclusive(async () => {
      log.push(`${id}-start`);
      await new Promise((r) => setTimeout(r, 5));
      log.push(`${id}-end`);
    });
  await Promise.all([task("A"), task("B")]);
  expect(log).toEqual(["A-start", "A-end", "B-start", "B-end"]);
});

test("runExclusive returns the task result and releases on throw", async () => {
  const m = createMutex();
  expect(await m.runExclusive(async () => 42)).toBe(42);
  await expect(m.runExclusive(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
  expect(await m.runExclusive(async () => "ok")).toBe("ok");
});

test("nested runExclusive on the same mutex THROWS (not silent deadlock)", async () => {
  // Regression: the mutex is non-reentrant. Before the guard, a nested call
  // deadlocked the promise chain forever (guardian loop hangs silently). Now it
  // throws a clear error so the bug surfaces in tests/dev, not in production.
  const m = createMutex();
  await expect(
    m.runExclusive(async () => {
      await m.runExclusive(async () => "never");
    }),
  ).rejects.toThrow(/reentrancy/);
});

test("nested runExclusive detected even after an await (async context propagates)", async () => {
  // The reentrancy must be caught across an await boundary — that's the whole
  // point of AsyncLocalStorage vs a simple flag. close.ts's swap happens after
  // settleFreedBase awaits.
  const m = createMutex();
  await expect(
    m.runExclusive(async () => {
      await new Promise((r) => setTimeout(r, 1));
      await m.runExclusive(async () => "never");
    }),
  ).rejects.toThrow(/reentrancy/);
});

test("consecutive (non-nested) runExclusive calls do NOT trip the reentrancy guard", async () => {
  // Sanity: sequential calls are legitimate and must keep working.
  const m = createMutex();
  expect(await m.runExclusive(async () => 1)).toBe(1);
  expect(await m.runExclusive(async () => 2)).toBe(2);
});
