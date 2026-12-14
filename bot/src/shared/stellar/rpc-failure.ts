import { RpcQueueTimeoutError } from "./rpc-limiter.js";
import { RpcHttpStatusError, RpcTransportError } from "./rpc-server.js";
import { RpcThrottledError } from "./rpc-throttle.js";

/**
 * One classification of RPC failures, shared by the pool (circuit breaker, readiness) and by the
 * long-running loops that decide whether to retry (the atomic redemption watcher), so a local
 * back-off refusal, a real 429, a quota response and a transport failure mean the same thing
 * everywhere, including when the pool wraps them in an `AggregateError`.
 */

const MAXIMUM_DEPTH = 8;

/** Errors this one contains: aggregate members and `cause`, one level at a time. */
function children(error: unknown): unknown[] {
  if (error instanceof AggregateError) return error.errors;
  if (error instanceof Error && error.cause !== undefined) return [error.cause];
  return [];
}

function isThrottleLeaf(error: unknown): boolean {
  if (error instanceof RpcThrottledError) return true;
  if (error instanceof RpcHttpStatusError)
    return error.throttle !== null || error.response.status === 429;
  return false;
}

function leaves(error: unknown, depth = 0): unknown[] {
  const nested = depth < MAXIMUM_DEPTH ? children(error) : [];
  if (nested.length === 0) return [error];
  return nested.flatMap((child) => leaves(child, depth + 1));
}

/**
 * Whether the error is nothing but provider throttling: a local back-off refusal
 * (`RpcThrottledError`) or an HTTP response the transport read as a throttle or quota signal,
 * alone or at every leaf of an `AggregateError`. A mix with any other failure is not throttling.
 */
export function isRpcThrottleError(error: unknown): boolean {
  const all = leaves(error);
  return all.length > 0 && all.every(isThrottleLeaf);
}

/** Whether any throttle in the error says the plan's quota, not a momentary rate, is used up. */
export function isRpcQuotaError(error: unknown): boolean {
  return (
    isRpcThrottleError(error) &&
    leaves(error).some(
      (leaf) =>
        (leaf instanceof RpcThrottledError && leaf.quotaExhausted) ||
        (leaf instanceof RpcHttpStatusError && leaf.throttle?.quotaExhausted === true),
    )
  );
}

/** Largest wait honoured, in line with the transport's cap on `Retry-After`. */
const MAXIMUM_WAIT_MS = 600_000;

/**
 * How long to wait before asking an endpoint again, when the error is only throttling; null
 * otherwise. A local refusal carries the gate's own reopening time. A real throttle response
 * carries at most the provider's `Retry-After`, so it falls back to `fallbackMs`. Several
 * endpoints: the earliest one that may answer again.
 */
export function rpcThrottleWaitMs(error: unknown, now: number, fallbackMs: number): number | null {
  if (!isRpcThrottleError(error)) return null;
  const waits = leaves(error).map((leaf) => {
    if (leaf instanceof RpcThrottledError) return Math.max(0, leaf.retryAt - now);
    const retryAfter = leaf instanceof RpcHttpStatusError ? (leaf.throttle?.retryAfterMs ?? 0) : 0;
    return Math.max(retryAfter, fallbackMs);
  });
  return Math.max(Math.min(...waits, MAXIMUM_WAIT_MS), 0);
}

/**
 * Whether the error is nothing but this process's own request queue being too long for the time a
 * request may wait (`RpcQueueTimeoutError`), alone or at every leaf of an `AggregateError`. Nothing
 * was sent, so it says nothing about the endpoint; it is transient, and retrying later is safe.
 */
export function isRpcQueueTimeoutError(error: unknown): boolean {
  const all = leaves(error);
  return all.length > 0 && all.every((leaf) => leaf instanceof RpcQueueTimeoutError);
}

/**
 * An endpoint availability failure, as opposed to an answer: the response never arrived intact, the
 * provider throttled, or the request could not leave the local queue in time. Retrying or failing
 * over may help; it says nothing about what an accepted request did.
 */
export function isRpcAvailabilityError(error: unknown): boolean {
  if (error instanceof RpcTransportError) return true;
  if (isRpcThrottleError(error) || isRpcQueueTimeoutError(error)) return true;
  // A mix of throttling and queue timeouts (several endpoints, several reasons) is still only
  // "could not get an answer"; a mix with any real failure is not.
  const all = leaves(error);
  return (
    all.length > 0 &&
    all.every((leaf) => isThrottleLeaf(leaf) || leaf instanceof RpcQueueTimeoutError)
  );
}

/**
 * Whether the error is nothing but the endpoint failing to answer: a transport failure, any HTTP
 * error status, or throttling, alone or at every leaf of an `AggregateError`. Unlike an
 * availability error this includes a plain 5xx, which is still not an answer about the contracts.
 */
export function isRpcEndpointFailure(error: unknown): boolean {
  const all = leaves(error);
  return (
    all.length > 0 &&
    all.every(
      (leaf) =>
        leaf instanceof RpcTransportError ||
        leaf instanceof RpcHttpStatusError ||
        leaf instanceof RpcThrottledError ||
        leaf instanceof RpcQueueTimeoutError,
    )
  );
}
