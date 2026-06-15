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
