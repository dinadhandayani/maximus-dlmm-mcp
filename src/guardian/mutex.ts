import { AsyncLocalStorage } from "node:async_hooks";

/**
 * A minimal async mutex: serializes runExclusive callbacks via a promise chain.
 * NOT re-entrant: calling runExclusive from inside a runExclusive callback deadlocks
 * the promise chain forever (no error, no timeout — the guardian loop silently hangs).
 *
 * To make that failure loud during development instead of silent, each runExclusive
 * callback runs inside an AsyncLocalStorage context. A nested runExclusive call on the
 * same mutex (detected via the context) throws immediately with a clear message
 * rather than deadlocking. This is defense-in-depth: the close→swap path currently
 * calls chain-level swapToken directly (not the MCP tool), so no reentrancy exists
 * today — but a future refactor that routes close's auto-swap through the mutex would
 * otherwise deadlock silently. The guard turns that into a thrown error caught in tests.
 */
export interface Mutex {
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
}

export function createMutex(): Mutex {
  let tail: Promise<unknown> = Promise.resolve();
  // Tracks whether the current async execution context is inside this mutex's
  // critical section. AsyncLocalStorage propagates across awaits, so a nested
  // runExclusive (even after an await) is detected correctly.
  const inside = new AsyncLocalStorage<boolean>();

  const runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    if (inside.getStore() === true) {
      throw new Error(
        "mutex reentrancy detected: runExclusive was called from inside a runExclusive " +
          "callback on the same mutex. The mutex is non-reentrant — this would deadlock. " +
          "Call the chain-level function directly instead of the mutex-guarded MCP tool.",
      );
    }
    // Run fn after the prior task settles (success or failure), and execute its
    // body inside the mutex's "held" context so a nested runExclusive on the same
    // mutex is detectable.
    const run = tail.then(
      () => inside.run(true, fn),
      () => inside.run(true, fn),
    );
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  return { runExclusive };
}
