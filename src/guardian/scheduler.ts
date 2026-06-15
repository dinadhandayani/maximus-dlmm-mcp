export interface GuardianHandle {
  stop: () => void;
}

export interface StartGuardianOptions {
  intervalMs: number;
  cycle: () => Promise<void>;
}

/**
 * Run `cycle` immediately, then every intervalMs. Never overlaps (a still-running
 * cycle is skipped, not re-entered) and never lets a thrown cycle stop the loop.
 */
export function startGuardian(opts: StartGuardianOptions): GuardianHandle {
  let busy = false;
  let stopped = false;

  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      await opts.cycle();
    } catch {
      // swallow: a failed cycle must not kill the scheduler
    } finally {
      busy = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), opts.intervalMs);

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
