import type { Clock } from "../shared/ports.js";

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep(ms, signal) {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason ?? new Error("aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  },
};

export interface ManualClock extends Clock {
  advance(ms: number): void;
  set(ms: number): void;
}

/** Deterministic clock for tests: `sleep` resolves when `advance` passes its deadline. */
export function createManualClock(start = 0): ManualClock {
  let current = start;
  let waiters: { at: number; resolve: () => void }[] = [];
  const flush = () => {
    const due = waiters.filter((w) => w.at <= current);
    waiters = waiters.filter((w) => w.at > current);
    for (const w of due) w.resolve();
  };
  return {
    now: () => current,
    sleep: (ms) => new Promise<void>((resolve) => waiters.push({ at: current + ms, resolve })),
    advance(ms) {
      current += ms;
      flush();
    },
    set(ms) {
      current = ms;
      flush();
    },
  };
}
