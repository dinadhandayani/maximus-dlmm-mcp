/**
 * A minimal async mutex: serializes runExclusive callbacks via a promise chain.
 * NOT re-entrant: calling runExclusive from inside a runExclusive callback deadlocks.
 */
export interface Mutex {
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
}

export function createMutex(): Mutex {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    runExclusive<T>(fn: () => Promise<T>): Promise<T> {
      const run = tail.then(fn, fn); // run after prior settles (success or failure)
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}
