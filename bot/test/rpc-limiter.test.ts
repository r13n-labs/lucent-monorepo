import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type RpcLimiterOptions,
  RpcLimiter,
  RpcLimiterRegistry,
  type RpcPermit,
  type RpcPriority,
  RpcQueueTimeoutError,
  runWithRpcPriority,
  scopedRpcPriority,
} from "../src/shared/stellar/rpc-limiter.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

function options(overrides: Partial<RpcLimiterOptions> = {}): RpcLimiterOptions {
  return {
    maxConcurrency: 4,
    requestsPerSecond: 5,
    queueTimeoutMs: 15_000,
    executionQueueTimeoutMs: 3_000,
    readRetries: 2,
    ...overrides,
  };
}

/** Starts a request and records the time (since `origin`) at which it was allowed to start. */
function request(
  limiter: RpcLimiter,
  origin: number,
  starts: Array<{ label: string; at: number; permit: RpcPermit }>,
  label: string,
  priority: RpcPriority = "monitor",
): Promise<RpcPermit> {
  return limiter.acquire(priority).then((permit) => {
    starts.push({ label, at: Date.now() - origin, permit });
    return permit;
  });
}

describe("RpcLimiter pacing", () => {
  it("paces a burst of 13 at the configured rate instead of starting them together", async () => {
    const limiter = new RpcLimiter(options({ maxConcurrency: 13 }));
    const origin = Date.now();
    const starts: Array<{ label: string; at: number; permit: RpcPermit }> = [];
    for (let index = 0; index < 13; index += 1) {
      void request(limiter, origin, starts, `r${index}`).then((permit) => permit.success());
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(starts.map((start) => start.at)).toEqual([0]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(starts).toHaveLength(13);
    // 5 requests per second, burst 1: starts 200 ms apart, the last one at 12 * 200 ms.
    expect(starts.map((start) => start.at)).toEqual(
      Array.from({ length: 13 }, (_, index) => index * 200),
    );
    // Any one-second window holds at most the rate plus the burst.
    for (const start of starts) {
      const inWindow = starts.filter(
        (other) => other.at >= start.at && other.at < start.at + 1_000,
      );
      expect(inWindow.length).toBeLessThanOrEqual(5);
    }
  });

  it("serves a queue first come, first served", async () => {
    const limiter = new RpcLimiter(options({ maxConcurrency: 1, requestsPerSecond: 0 }));
    const origin = Date.now();
    const starts: Array<{ label: string; at: number; permit: RpcPermit }> = [];
    for (const label of ["a", "b", "c", "d"]) void request(limiter, origin, starts, label);
    await vi.advanceTimersByTimeAsync(0);
    for (let step = 0; step < 3; step += 1) {
      starts[step]?.permit.success();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(starts.map((start) => start.label)).toEqual(["a", "b", "c", "d"]);
  });

  it("caps requests in flight and releases a slot when a request ends", async () => {
    const limiter = new RpcLimiter(options({ maxConcurrency: 2, requestsPerSecond: 0 }));
    const origin = Date.now();
    const starts: Array<{ label: string; at: number; permit: RpcPermit }> = [];
    for (const label of ["a", "b", "c"]) void request(limiter, origin, starts, label);
    await vi.advanceTimersByTimeAsync(0);
    expect(starts.map((start) => start.label)).toEqual(["a", "b"]);
    expect(limiter.status()).toMatchObject({ inFlight: 2, queueDepth: 1 });
    starts[0]?.permit.failed();
    await vi.advanceTimersByTimeAsync(0);
    expect(starts.map((start) => start.label)).toEqual(["a", "b", "c"]);
  });

  it("returns the token of a request that was never sent", async () => {
    const limiter = new RpcLimiter(options());
    const origin = Date.now();
    const starts: Array<{ label: string; at: number; permit: RpcPermit }> = [];
    void request(limiter, origin, starts, "refused");
    await vi.advanceTimersByTimeAsync(0);
    starts[0]?.permit.unsent();
    void request(limiter, origin, starts, "next");
    await vi.advanceTimersByTimeAsync(0);
    // The refusal cost no time: the next request starts at once, not 200 ms later.
    expect(starts.map((start) => start.at)).toEqual([0, 0]);
  });

  it("ignores a second report for the same permit", async () => {
    const limiter = new RpcLimiter(options({ maxConcurrency: 1, requestsPerSecond: 0 }));
    const permit = await limiter.acquire("monitor");
    permit.success();
    permit.failed();
    permit.rateLimited(1_000);
    expect(limiter.status().inFlight).toBe(0);
  });
});

describe("RpcLimiter priority", () => {
  it("lets execution requests overtake queued monitoring reads", async () => {
    const limiter = new RpcLimiter(options({ maxConcurrency: 1, requestsPerSecond: 0 }));
    const origin = Date.now();
    const starts: Array<{ label: string; at: number; permit: RpcPermit }> = [];
    void request(limiter, origin, starts, "running");
    await vi.advanceTimersByTimeAsync(0);
    for (const label of ["read1", "read2", "read3"]) void request(limiter, origin, starts, label);
    void request(limiter, origin, starts, "submit", "execution");
    void request(limiter, origin, starts, "status", "execution");
    await vi.advanceTimersByTimeAsync(0);
    for (let step = 0; step < 5; step += 1) {
      starts[step]?.permit.success();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(starts.map((start) => start.label)).toEqual([
      "running",
      "submit",
      "status",
      "read1",
      "read2",
      "read3",
    ]);
  });

  it("carries a priority scope through asynchronous calls", async () => {
    expect(scopedRpcPriority()).toBeUndefined();
    await runWithRpcPriority("execution", async () => {
      await Promise.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(scopedRpcPriority()).toBe("execution");
      await Promise.all([1, 2].map(async () => scopedRpcPriority()));
    });
    expect(scopedRpcPriority()).toBeUndefined();
  });
});

describe("RpcLimiter queue deadline", () => {
  it("refuses a request that cannot start in time, with a typed error", async () => {
    const limiter = new RpcLimiter(options({ maxConcurrency: 1, requestsPerSecond: 0 }));
    const holder = await limiter.acquire("monitor");
    const waiting = limiter.acquire("monitor");
    const outcome = waiting.then(
      () => "started",
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(14_999);
    expect(limiter.status().queueDepth).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(error).toBeInstanceOf(RpcQueueTimeoutError);
    expect(error).toMatchObject({ priority: "monitor", waitedMs: 15_000 });
    expect(limiter.status().queueDepth).toBe(0);
    holder.success();
  });

  it("gives execution requests their own, shorter deadline", async () => {
    const limiter = new RpcLimiter(options({ maxConcurrency: 1, requestsPerSecond: 0 }));
    const holder = await limiter.acquire("monitor");
    const outcome = limiter.acquire("execution").then(
      () => "started",
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(outcome).resolves.toMatchObject({ name: "RpcQueueTimeoutError", waitedMs: 3_000 });
    holder.success();
  });

  it("times a request out while the rate limit, not a slot, holds it back", async () => {
    const limiter = new RpcLimiter(options({ requestsPerSecond: 1, executionQueueTimeoutMs: 500 }));
    (await limiter.acquire("monitor")).success();
    const outcome = limiter.acquire("execution").then(
      () => "started",
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(500);
    await expect(outcome).resolves.toBeInstanceOf(RpcQueueTimeoutError);
  });

  it("keeps a retried request's place and original deadline", async () => {
    const limiter = new RpcLimiter(options({ maxConcurrency: 1, requestsPerSecond: 0 }));
    const first = await limiter.acquire("monitor");
    const later = limiter.acquire("monitor");
    await vi.advanceTimersByTimeAsync(10_000);
    const started: string[] = [];
    const retried = limiter.acquire("monitor", first.entry).then((permit) => {
      started.push("retried");
      return permit;
    });
    void later.then(() => started.push("later"));
    first.rateLimited(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(["retried"]);
    expect(first.entry.deadlineAt - first.entry.arrivedAt).toBe(15_000);
    (await retried).success();
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(["retried", "later"]);
  });
});

describe("RpcLimiter adaptation", () => {
  it("halves the rate on a rate-limit response, down to a floor, and holds starts for the delay", async () => {
    const limiter = new RpcLimiter(options({ requestsPerSecond: 10, maxConcurrency: 1 }));
    expect(limiter.status().effectiveRate).toBe(10);
    let permit = await limiter.acquire("monitor");
    permit.rateLimited(1_000);
    expect(limiter.status().effectiveRate).toBe(5);
    const origin = Date.now();
    const next = limiter.acquire("monitor");
    await vi.advanceTimersByTimeAsync(999);
    expect(limiter.status().queueDepth).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    permit = await next;
    expect(Date.now() - origin).toBe(1_000);
    for (const expected of [2.5, 2, 2]) {
      permit.rateLimited(0);
      expect(limiter.status().effectiveRate).toBe(expected);
      await vi.advanceTimersByTimeAsync(1_000);
      permit = await limiter.acquire("monitor");
    }
    permit.success();
  });

  it("counts one overload once: answers to requests sent together lower the rate once", async () => {
    const limiter = new RpcLimiter(options({ requestsPerSecond: 20, burst: 5, maxConcurrency: 5 }));
    const permits = await Promise.all([1, 2, 3, 4, 5].map(() => limiter.acquire("monitor")));
    for (const permit of permits) permit.rateLimited(0);
    expect(limiter.status().effectiveRate).toBe(10);
  });

  it("recovers gradually on success, only after the hold, never above the configured rate", async () => {
    const limiter = new RpcLimiter(
      options({ requestsPerSecond: 10, recoveryHoldMs: 5_000, maxConcurrency: 1 }),
    );
    (await limiter.acquire("monitor")).rateLimited(0);
    expect(limiter.status().effectiveRate).toBe(5);
    await vi.advanceTimersByTimeAsync(1_000);
    (await limiter.acquire("monitor")).success();
    // Inside the hold: the success changes nothing.
    expect(limiter.status().effectiveRate).toBe(5);
    await vi.advanceTimersByTimeAsync(5_000);
    const rates: number[] = [];
    for (let step = 0; step < 14; step += 1) {
      (await limiter.acquire("monitor")).success();
      rates.push(limiter.status().effectiveRate);
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(rates[0]).toBe(5.5);
    expect(rates).toEqual([...rates].sort((a, b) => a - b));
    expect(rates.at(-1)).toBe(10);
  });

  it("does not adapt when pacing is off, but still honours the delay", async () => {
    const limiter = new RpcLimiter(options({ requestsPerSecond: 0, maxConcurrency: 1 }));
    (await limiter.acquire("monitor")).rateLimited(2_000);
    expect(limiter.status().effectiveRate).toBe(0);
    const next = limiter.acquire("monitor");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(limiter.status().queueDepth).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    (await next).success();
  });
});

describe("RpcLimiterRegistry", () => {
  it("gives every client of one URL the same limiter, however the URL is written", () => {
    const registry = new RpcLimiterRegistry(options());
    const a = registry.forUrl("https://rpc.example.test/key");
    expect(registry.forUrl("https://rpc.example.test/key")).toBe(a);
    expect(registry.forUrl("https://RPC.example.test:443/key")).toBe(a);
    expect(registry.forUrl("https://rpc.example.test/other")).not.toBe(a);
  });

  it("reports status under a URL-free label", () => {
    const registry = new RpcLimiterRegistry(options());
    registry.forUrl("https://rpc.example.test/SECRET-KEY");
    const text = JSON.stringify(registry.statuses());
    expect(text).not.toContain("SECRET-KEY");
    expect(text).toContain("rpc.example.test");
  });

  it("rejects invalid options when built", () => {
    expect(() => new RpcLimiterRegistry(options({ maxConcurrency: 0 }))).toThrow(/concurrency/);
    expect(() => new RpcLimiterRegistry(options({ requestsPerSecond: -1 }))).toThrow(/per second/);
    expect(() => new RpcLimiterRegistry(options({ queueTimeoutMs: 0 }))).toThrow(/queue timeout/);
  });
});
