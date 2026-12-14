import { describe, expect, it } from "vitest";

import { isTransientAtomicError } from "../src/redemption/services/atomic-worker.js";
import {
  isRpcAvailabilityError,
  isRpcQuotaError,
  isRpcThrottleError,
  rpcThrottleWaitMs,
} from "../src/shared/stellar/rpc-failure.js";
import { RpcHttpStatusError, RpcTransportError } from "../src/shared/stellar/rpc-server.js";
import { RpcThrottledError } from "../src/shared/stellar/rpc-throttle.js";

const NOW = 1_000_000;
const refusal = (retryAt = NOW + 30_000, quota = false) =>
  new RpcThrottledError(quota, retryAt, false);
const http429 = (retryAfterMs: number | null = 30_000) =>
  new RpcHttpStatusError(429, "HTTP 429", { retryAfterMs, quotaExhausted: false });
const quota402 = () =>
  new RpcHttpStatusError(402, "HTTP 402", { retryAfterMs: null, quotaExhausted: true });

describe("shared RPC failure classification", () => {
  it("sees a local back-off refusal inside the pool's AggregateError", () => {
    const wrapped = new AggregateError([refusal()], "resolve transaction failed");
    expect(isRpcThrottleError(wrapped)).toBe(true);
    expect(isRpcAvailabilityError(wrapped)).toBe(true);
    expect(isTransientAtomicError(wrapped)).toBe(true);
  });

  it("sees throttles nested in aggregates and causes, and quota-classified HTTP errors", () => {
    const nested = new AggregateError(
      [new AggregateError([http429()]), new Error("wrapped", { cause: quota402() })],
      "outer",
    );
    expect(isRpcThrottleError(nested)).toBe(true);
    expect(isRpcQuotaError(nested)).toBe(true);
    expect(isRpcQuotaError(new AggregateError([http429()]))).toBe(false);
    expect(isRpcQuotaError(new AggregateError([refusal(NOW + 1, true)]))).toBe(true);
  });

  it("does not call a mixed or ordinary failure a throttle", () => {
    expect(isRpcThrottleError(new AggregateError([refusal(), new Error("bad xdr")]))).toBe(false);
    expect(isRpcThrottleError(new Error("boom"))).toBe(false);
    expect(isRpcThrottleError(new AggregateError([]))).toBe(false);
    const mixed = new AggregateError([refusal(), new RpcTransportError("timeout", "timed out")]);
    expect(isRpcThrottleError(mixed)).toBe(false);
    expect(isRpcAvailabilityError(mixed)).toBe(false);
    expect(isRpcAvailabilityError(new RpcTransportError("network", "reset"))).toBe(true);
  });

  it("waits for the gate's reopening time, or the provider's Retry-After", () => {
    expect(rpcThrottleWaitMs(new AggregateError([refusal(NOW + 30_000)]), NOW, 5_000)).toBe(30_000);
    expect(rpcThrottleWaitMs(new AggregateError([refusal(NOW - 1)]), NOW, 5_000)).toBe(0);
    expect(rpcThrottleWaitMs(new AggregateError([http429(30_000)]), NOW, 5_000)).toBe(30_000);
    expect(rpcThrottleWaitMs(new AggregateError([http429(null)]), NOW, 5_000)).toBe(5_000);
    // Two endpoints: the first one that may answer again.
    expect(
      rpcThrottleWaitMs(new AggregateError([refusal(NOW + 40_000), refusal(NOW + 9_000)]), NOW, 0),
    ).toBe(9_000);
    expect(rpcThrottleWaitMs(refusal(NOW + 9_999_999), NOW, 0)).toBe(600_000);
    expect(rpcThrottleWaitMs(new Error("boom"), NOW, 0)).toBeNull();
  });
});
