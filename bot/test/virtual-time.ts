import { vi } from "vitest";

/**
 * Lets a promise that depends on real loopback I/O and on faked timers settle: virtual time
 * advances a few milliseconds at a time while the event loop turns between steps, so socket events
 * (which are not faked) interleave with limiter and gate timers (which are). Install
 * `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })` first; `setImmediate`
 * must stay real.
 */
export async function drive<T>(promise: Promise<T>, limitMs = 600_000, stepMs = 5): Promise<T> {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let elapsed = 0; !settled; elapsed += stepMs) {
    if (elapsed > limitMs) throw new Error(`still pending after ${limitMs} ms of virtual time`);
    await vi.advanceTimersByTimeAsync(stepMs);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return promise;
}

/** Lets the already-fired requests reach the loopback server, without moving virtual time. */
export async function settleIo(rounds = 5): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
  }
}
