import { describe, expect, it } from "vitest";

import {
  RpcThrottle,
  RpcThrottledError,
  type ThrottleSignal,
  parseRetryAfter,
  throttleReadinessReason,
  throttleSignalOf,
} from "../src/shared/stellar/rpc-throttle.js";

function throttle(random = 0) {
  const clock = { now: 1_000_000 };
  const gate = new RpcThrottle({
    baseMs: 2_000,
    maxMs: 60_000,
    maxRetryAfterMs: 600_000,
    clock: () => clock.now,
    random: () => random,
  });
  return { clock, gate };
}

const blocked = (gate: RpcThrottle) => {
  try {
    gate.admit();
    return false;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcThrottledError);
    return true;
  }
};

/** Closes an open gate the way a first 429 does: admit a request, then report it throttled. */
const throttleOnce = (
  gate: RpcThrottle,
  signal: ThrottleSignal = { retryAfterMs: null, quotaExhausted: false },
) => gate.recordThrottled(gate.admit(), signal);

const retryDelay = (gate: RpcThrottle, now: number) =>
  Date.parse(gate.status().retryAt ?? "") - now;

describe("RpcThrottle back-off", () => {
  it("lets everything through until the provider throttles", () => {
    const { gate } = throttle();
    for (let index = 0; index < 100; index += 1) gate.admit();
    expect(gate.status()).toEqual({ state: "ok", retryAt: null, consecutive: 0 });
  });

  it("doubles the delay on each consecutive throttle up to the cap", () => {
    const { clock, gate } = throttle(0.999999);
    const delays: number[] = [];
    let ticket = gate.admit();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      gate.recordThrottled(ticket, { retryAfterMs: null, quotaExhausted: false });
      delays.push(retryDelay(gate, clock.now));
      clock.now = Date.parse(gate.status().retryAt ?? "");
      ticket = gate.admit(); // the recovery probe
    }
    expect(delays.map((delay) => Math.round(delay / 100) * 100)).toEqual([
      2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000,
    ]);
  });

  it("jitters each delay between half and all of the exponential delay", () => {
    for (const [random, expected] of [
      [0, 1_000],
      [0.5, 1_500],
      [0.999999, 2_000],
    ] as const) {
      const { clock, gate } = throttle(random);
      throttleOnce(gate);
      expect(Math.round(retryDelay(gate, clock.now) / 10) * 10).toBe(expected);
    }
  });

  it("never waits less than Retry-After and caps a bogus one", () => {
    const first = throttle();
    throttleOnce(first.gate, { retryAfterMs: 30_000, quotaExhausted: false });
    expect(retryDelay(first.gate, first.clock.now)).toBe(30_000);

    const bogus = throttle();
    throttleOnce(bogus.gate, { retryAfterMs: 86_400_000, quotaExhausted: false });
    expect(retryDelay(bogus.gate, bogus.clock.now)).toBe(600_000);

    const shorter = throttle(0.999999);
    throttleOnce(shorter.gate, { retryAfterMs: 500, quotaExhausted: false });
    expect(retryDelay(shorter.gate, shorter.clock.now)).toBe(2_000);
  });

  it("refuses requests locally while closed and lets exactly one recovery probe through", () => {
    const { clock, gate } = throttle();
    throttleOnce(gate, { retryAfterMs: 10_000, quotaExhausted: false });
    expect(blocked(gate)).toBe(true);
    clock.now += 9_999;
    expect(blocked(gate)).toBe(true);
    clock.now += 1;
    expect(blocked(gate)).toBe(false); // the probe
    expect(blocked(gate)).toBe(true); // others wait for its answer
    expect(blocked(gate)).toBe(true);
  });

  it("recovers at once when the probe succeeds", () => {
    const { clock, gate } = throttle();
    throttleOnce(gate, { retryAfterMs: 10_000, quotaExhausted: false });
    clock.now += 10_000;
    gate.recordSuccess(gate.admit());
    expect(gate.status().state).toBe("ok");
    for (let index = 0; index < 10; index += 1) gate.admit();
    // The next throttle starts again from the base delay.
    throttleOnce(gate);
    expect(gate.status().consecutive).toBe(1);
  });

  it("closes again, for longer, when the probe is throttled", () => {
    const { clock, gate } = throttle(0.999999);
    throttleOnce(gate);
    clock.now += 2_000;
    gate.recordThrottled(gate.admit(), { retryAfterMs: null, quotaExhausted: false });
    expect(gate.status().consecutive).toBe(2);
    expect(Math.round(retryDelay(gate, clock.now) / 100) * 100).toBe(4_000);
  });

  it("frees the probe slot when the probe fails for another reason", () => {
    const { clock, gate } = throttle();
    throttleOnce(gate);
    clock.now += 2_000;
    const probe = gate.admit();
    expect(blocked(gate)).toBe(true);
    gate.recordOtherFailure(probe);
    expect(blocked(gate)).toBe(false);
  });

  it("does not escalate on responses to requests that left before the gate closed", () => {
    const { clock, gate } = throttle(0.999999);
    const inFlight = Array.from({ length: 12 }, () => gate.admit());
    for (const ticket of inFlight) {
      gate.recordThrottled(ticket, { retryAfterMs: null, quotaExhausted: false });
    }
    expect(gate.status().consecutive).toBe(1);
    expect(Math.round(retryDelay(gate, clock.now) / 100) * 100).toBe(2_000);
    // A later Retry-After in the same episode may still lengthen the wait.
    gate.recordThrottled(inFlight[0]!, { retryAfterMs: 20_000, quotaExhausted: false });
    expect(retryDelay(gate, clock.now)).toBe(20_000);
  });

  it("reports quota exhaustion separately from rate limiting", () => {
    const { gate } = throttle();
    throttleOnce(gate, { retryAfterMs: null, quotaExhausted: true });
    expect(gate.status().state).toBe("quota_exhausted");
    expect(() => gate.admit()).toThrow(/RPC quota exhausted/);
    const limited = throttle().gate;
    throttleOnce(limited);
    expect(() => limited.admit()).toThrow(/RPC rate limited/);
  });

  it("rejects nonsensical tuning", () => {
    expect(() => new RpcThrottle({ baseMs: 0 })).toThrow(/base delay/);
    expect(() => new RpcThrottle({ baseMs: 5_000, maxMs: 1_000 })).toThrow(/maximum delay/);
  });
});

describe("throttle signals", () => {
  it.each([
    [429, null, "", { retryAfterMs: null, quotaExhausted: false }],
    [429, 30_000, "", { retryAfterMs: 30_000, quotaExhausted: false }],
    [503, 5_000, "", { retryAfterMs: 5_000, quotaExhausted: false }],
    [429, null, '{"error":"Monthly quota exceeded"}', { retryAfterMs: null, quotaExhausted: true }],
    [429, 7_200_000, "", { retryAfterMs: 7_200_000, quotaExhausted: true }],
    [402, null, "", { retryAfterMs: null, quotaExhausted: true }],
    [403, null, "You have exceeded your plan limit", { retryAfterMs: null, quotaExhausted: true }],
    [
      429,
      null,
      '{"error":{"code":429,"message":"Monthly capacity limit exceeded. Visit https://dashboard.example.test/plans to upgrade your scaling policy for continued service."}}',
      { retryAfterMs: null, quotaExhausted: true },
    ],
    [
      429,
      null,
      '{"error":{"code":429,"message":"Your app has exceeded its compute units per second capacity."}}',
      { retryAfterMs: null, quotaExhausted: false },
    ],
    [429, null, "Too Many Requests", { retryAfterMs: null, quotaExhausted: false }],
    [429, null, "rate limit exceeded, retry in 10s", { retryAfterMs: null, quotaExhausted: false }],
  ])("reads %i (Retry-After %s) as throttling", (status, retryAfter, body, expected) => {
    expect(throttleSignalOf(status, retryAfter, body)).toEqual(expected);
  });

  it.each([
    [503, null, ""],
    [500, 5_000, ""],
    [502, null, "bad gateway"],
    [403, null, "forbidden"],
    [404, null, "quota"],
    [400, null, ""],
  ])("does not treat %i (Retry-After %s) as throttling", (status, retryAfter, body) => {
    expect(throttleSignalOf(status, retryAfter, body)).toBeNull();
  });

  it("parses Retry-After as seconds or as an HTTP date", () => {
    const now = Date.parse("2026-11-25T10:00:00Z");
    expect(parseRetryAfter("30", now)).toBe(30_000);
    expect(parseRetryAfter(" 0 ", now)).toBe(0);
    expect(parseRetryAfter("Wed, 25 Nov 2026 10:01:00 GMT", now)).toBe(60_000);
    expect(parseRetryAfter("Wed, 25 Nov 2026 09:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("soon", now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
  });
});

describe("throttleReadinessReason", () => {
  const ok = { throttle: { state: "ok" as const, retryAt: null, consecutive: 0 } };
  const limited = {
    throttle: { state: "rate_limited" as const, retryAt: "2026-11-25T10:00:00Z", consecutive: 1 },
  };
  const quota = {
    throttle: {
      state: "quota_exhausted" as const,
      retryAt: "2026-11-25T10:00:00Z",
      consecutive: 1,
    },
  };

  it("names quota exhaustion only when no endpoint can serve", () => {
    expect(throttleReadinessReason([quota])).toBe("rpc quota exhausted");
    expect(throttleReadinessReason([quota, quota])).toBe("rpc quota exhausted");
    expect(throttleReadinessReason([quota, limited])).toBe("rpc rate limited (backing off)");
    expect(throttleReadinessReason([limited])).toBe("rpc rate limited (backing off)");
    expect(throttleReadinessReason([quota, ok])).toBeNull();
    expect(throttleReadinessReason([{}])).toBeNull();
    expect(throttleReadinessReason([])).toBeNull();
  });
});
