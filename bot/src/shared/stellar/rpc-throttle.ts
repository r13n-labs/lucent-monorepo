/**
 * Back-off when the RPC provider throttles us.
 *
 * One `RpcThrottle` belongs to one endpoint and sits in the transport (`createRpcServer`), so every
 * caller of that endpoint (all polling loops, the SDK contract clients, the resolution probes)
 * shares it, and it works with a single configured endpoint, where the pool's circuit breaker
 * deliberately never removes the only endpoint.
 *
 * - An HTTP 429, or a 503 that carries `Retry-After`, closes the gate for a delay that grows
 *   exponentially with each consecutive throttle (with jitter, up to a cap) and is never shorter
 *   than the provider's `Retry-After`.
 * - While the gate is closed, requests fail locally with `RpcThrottledError` and send nothing, so
 *   a 5 s poll costs no quota while the provider says to wait.
 * - When the delay has passed, exactly one request is let through as a recovery probe; the rest
 *   keep failing locally until it answers. Only the probe's success reopens the gate (at once);
 *   another throttle of the probe closes it again for longer. Requests already in flight when the
 *   gate closed may complete in any order: their answers are matched to the gate's generation
 *   by ticket and never reopen it, release the probe or restart the back-off.
 *
 * This only gates requests. It never repeats one, so a submission is still sent at most once.
 */

export type RpcThrottleState = "ok" | "rate_limited" | "quota_exhausted";

export type RpcThrottleStatus = {
  state: RpcThrottleState;
  /** When the gate lets the next recovery probe through; null while the gate is open. */
  retryAt: string | null;
  consecutive: number;
};

export type ThrottleSignal = {
  /** The provider's `Retry-After`, in milliseconds, when it sent one. */
  retryAfterMs: number | null;
  /** The response says the plan's quota, not a momentary rate, is used up. */
  quotaExhausted: boolean;
};

export type RpcThrottleOptions = {
  /** Delay after the first throttle, before jitter. */
  baseMs?: number;
  /** Upper bound of the exponential part of the delay. */
  maxMs?: number;
  /** Upper bound honoured for a provider's `Retry-After`, so a bogus value cannot idle a keeper. */
  maxRetryAfterMs?: number;
  clock?: () => number;
  /** Uniform random source in [0, 1); injectable for tests. */
  random?: () => number;
};

export class RpcThrottledError extends Error {
  readonly quotaExhausted: boolean;
  readonly retryAt: number;

  constructor(quotaExhausted: boolean, retryAt: number, probeInFlight: boolean) {
    super(
      `${quotaExhausted ? "RPC quota exhausted" : "RPC rate limited"}: ${
        probeInFlight ? "waiting for the recovery probe" : "backing off"
      } until ${new Date(retryAt).toISOString()}`,
    );
    this.name = "RpcThrottledError";
    this.quotaExhausted = quotaExhausted;
    this.retryAt = retryAt;
  }
}

/**
 * Admission of one request: the throttle generation it was let through in, and whether it is the
 * recovery probe. Every completion is reported with its ticket, so an answer to a request that
 * left before the gate closed can neither reopen the gate nor release the probe's slot.
 */
export type RpcThrottleTicket = {
  readonly generation: number;
  readonly probe: boolean;
};

export class RpcThrottle {
  readonly #baseMs: number;
  readonly #maxMs: number;
  readonly #maxRetryAfterMs: number;
  readonly #clock: () => number;
  readonly #random: () => number;
  #consecutive = 0;
  #blockedUntil = 0;
  #quotaExhausted = false;
  /** Counts closures of the gate; never reset, so any older ticket is recognisably stale. */
  #generation = 0;
  /** The one request allowed to test a closed gate, until it completes. */
  #probe: RpcThrottleTicket | null = null;

  constructor(options: RpcThrottleOptions = {}) {
    this.#baseMs = options.baseMs ?? 2_000;
    this.#maxMs = options.maxMs ?? 60_000;
    this.#maxRetryAfterMs = options.maxRetryAfterMs ?? 600_000;
    this.#clock = options.clock ?? Date.now;
    this.#random = options.random ?? Math.random;
    if (!Number.isInteger(this.#baseMs) || this.#baseMs < 1) {
      throw new Error("RPC throttle base delay must be a positive integer number of milliseconds");
    }
    if (!Number.isInteger(this.#maxMs) || this.#maxMs < this.#baseMs) {
      throw new Error("RPC throttle maximum delay must be an integer of at least the base delay");
    }
    if (!Number.isInteger(this.#maxRetryAfterMs) || this.#maxRetryAfterMs < 0) {
      throw new Error("RPC throttle maximum Retry-After must be a non-negative integer");
    }
  }

  /**
   * Lets a request through and returns its ticket, or throws `RpcThrottledError` without any
   * network traffic. Report the request's completion with exactly one of the `record*` methods.
   */
  admit(): RpcThrottleTicket {
    if (this.#consecutive === 0) return { generation: this.#generation, probe: false };
    const now = this.#clock();
    if (now < this.#blockedUntil) {
      throw new RpcThrottledError(this.#quotaExhausted, this.#blockedUntil, false);
    }
    if (this.#probe !== null) {
      throw new RpcThrottledError(this.#quotaExhausted, this.#blockedUntil, true);
    }
    const ticket = { generation: this.#generation, probe: true };
    this.#probe = ticket;
    return ticket;
  }

  /**
   * A valid JSON-RPC response arrived. While the gate is closed only the recovery probe's answer
   * proves the provider is serving again; a sibling that left before the gate closed says nothing
   * about it and changes nothing.
   */
  recordSuccess(ticket: RpcThrottleTicket): void {
    if (this.#consecutive === 0) return;
    if (ticket !== this.#probe) return;
    this.#consecutive = 0;
    this.#blockedUntil = 0;
    this.#quotaExhausted = false;
    this.#probe = null;
  }

  /** The request failed for a reason other than throttling; only the probe's slot is released. */
  recordOtherFailure(ticket: RpcThrottleTicket): void {
    if (ticket === this.#probe) this.#probe = null;
  }

  recordThrottled(ticket: RpcThrottleTicket, signal: ThrottleSignal): void {
    const now = this.#clock();
    const retryAfter =
      signal.retryAfterMs === null
        ? 0
        : Math.min(Math.max(signal.retryAfterMs, 0), this.#maxRetryAfterMs);
    // Quota evidence holds for the whole episode: a later, plainer 429 does not erase it.
    this.#quotaExhausted ||= signal.quotaExhausted;
    if (this.#consecutive > 0 && ticket !== this.#probe) {
      // A response to a request that left before the gate closed: it is the same episode, so it
      // may lengthen the wait (a later Retry-After) but must not escalate the back-off again, and
      // it must not release the recovery probe's slot.
      this.#blockedUntil = Math.max(this.#blockedUntil, now + retryAfter);
      return;
    }
    // Either the first throttle, or the recovery probe came back throttled.
    this.#probe = null;
    this.#generation += 1;
    this.#consecutive += 1;
    const exponential = Math.min(
      this.#maxMs,
      this.#baseMs * 2 ** Math.min(this.#consecutive - 1, 30),
    );
    // Equal jitter: half the delay is fixed so the back-off is real, half is random so that
    // several keepers sharing a provider do not retry in step.
    const jittered = exponential / 2 + (this.#random() * exponential) / 2;
    this.#blockedUntil = now + Math.max(Math.ceil(jittered), retryAfter);
  }

  status(): RpcThrottleStatus {
    if (this.#consecutive === 0) return { state: "ok", retryAt: null, consecutive: 0 };
    return {
      state: this.#quotaExhausted ? "quota_exhausted" : "rate_limited",
      retryAt: new Date(this.#blockedUntil).toISOString(),
      consecutive: this.#consecutive,
    };
  }
}

/**
 * Whether the pool, as a whole, is unavailable because the provider throttles every endpoint; the
 * reason a keeper reports as not ready. Null while at least one endpoint can still serve.
 */
export function throttleReadinessReason(
  statuses: ReadonlyArray<{ throttle?: RpcThrottleStatus }>,
): string | null {
  if (statuses.length === 0) return null;
  const states = statuses.map((status) => status.throttle?.state ?? "ok");
  if (states.some((state) => state === "ok")) return null;
  return states.every((state) => state === "quota_exhausted")
    ? "rpc quota exhausted"
    : "rpc rate limited (backing off)";
}

const QUOTA_TEXT =
  /quota|monthly|credits?\b|usage limit|plan limit|capacity limit|upgrade (?:your )?(?:plan|scaling policy)|exceeded (?:your |the )?(?:plan|allowance)|out of requests/i;

/**
 * What an HTTP error response says about throttling, or null when it is no throttling signal.
 *
 * 429 is the standard throttle. 503 counts only with a `Retry-After`: a bare 503 is an ordinary
 * outage and keeps the circuit-breaker path. A 402, or a 429/403 whose body talks about a quota,
 * plan or credits, or whose `Retry-After` is an hour or more, is read as quota exhaustion. That
 * last part is a provider-agnostic heuristic; the body is only pattern-matched, never kept.
 */
export function throttleSignalOf(
  status: number,
  retryAfterMs: number | null,
  body: string,
): ThrottleSignal | null {
  const throttled = status === 429 || (status === 503 && retryAfterMs !== null);
  const paymentRequired = status === 402;
  const quotaStatus = status === 429 || status === 403;
  if (!throttled && !paymentRequired && !(quotaStatus && QUOTA_TEXT.test(body))) return null;
  const quotaExhausted =
    paymentRequired ||
    (quotaStatus && QUOTA_TEXT.test(body)) ||
    (status === 429 && retryAfterMs !== null && retryAfterMs >= 3_600_000);
  return { retryAfterMs, quotaExhausted };
}

/** `Retry-After` as milliseconds: delta-seconds or an HTTP date; null when absent or unusable. */
export function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}
