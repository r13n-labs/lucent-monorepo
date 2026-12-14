import { afterEach, describe, expect, it, vi } from "vitest";

import { PeriodicTask } from "../src/shared/services/periodic-task.js";

afterEach(() => vi.useRealTimers());
describe("periodic dependency polling", () => {
  it("serializes concurrent polls and awaits them during shutdown", async () => {
    let complete!: () => void;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const task = new PeriodicTask({ intervalMs: 1000, run, onError: async () => {} });
    const first = task.poll();
    const second = task.poll();
    await Promise.resolve();
    const stopped = vi.fn();
    const shutdown = task.stop().then(stopped);
    expect(run).toHaveBeenCalledOnce();
    expect(stopped).not.toHaveBeenCalled();
    complete();
    await Promise.all([first, second, shutdown]);
    expect(stopped).toHaveBeenCalledOnce();
  });
  it("does not create duplicate timers when restarted during initial polling", async () => {
    vi.useFakeTimers();
    let complete!: () => void;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const task = new PeriodicTask({ intervalMs: 1000, run, onError: async () => {} });
    const first = task.start();
    await Promise.resolve();
    const stop = task.stop();
    const second = task.start();
    complete();
    await Promise.all([first, stop, second]);
    expect(vi.getTimerCount()).toBe(1);
    await task.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
