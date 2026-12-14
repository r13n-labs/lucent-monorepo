import { AsyncLocalStorage } from "node:async_hooks";

import { endpointLabel } from "./rpc-url.js";

/**
 * Client-side pacing of the requests one process sends to one RPC endpoint.
 *
 * A provider plan limits requests per second, and a keeper that fires a dozen simulations at once
 * (a policy refresh, a startup snapshot) is throttled by a plan whose average rate it never comes
 * near. The limiter sits in the transport (`createRpcServer`), so every client of one endpoint in
 * the process shares it, and makes those requests wait their turn instead of leaving together:
 *
 * - at most `maxConcurrency` requests are in flight;
 * - at most `requestsPerSecond` requests start per second (a token bucket of `burst` tokens);
 * - waiting is first come, first served within a priority class, and the `execution` class (the
 *   requests that act on chain: prepare-time reads, simulation, submission, status polls) always
 *   goes before the `monitor` class (background reads);
 * - a request that cannot start before its deadline fails with `RpcQueueTimeoutError` and sends
 *   nothing;
 * - a provider rate-limit response lowers the effective rate multiplicatively (down to a floor) and
 *   pauses starts for the `Retry-After`; successes raise it again, a step at a time, once a hold
 *   period without a throttle has passed.
 *
 * The limiter never repeats a request by itself and never decides what is safe to repeat: the
 * transport does that, for idempotent reads only.
 */

export type RpcPriority = "execution" | "monitor";

/**
 * The priority of the requests made inside `run`. It travels with the asynchronous call chain, so
 * a service that acts on chain tags its whole prepare, sign and submit sequence once, and the
 * readers, contract clients and polling helpers below it need no flag of their own.
 */
const priorityScope = new AsyncLocalStorage<RpcPriority>();

export function runWithRpcPriority<T>(priority: RpcPriority, run: () => T): T {
  return priorityScope.run(priority, run);
}

/** The priority set by the enclosing `runWithRpcPriority`, or undefined outside any. */
export function scopedRpcPriority(): RpcPriority | undefined {
  return priorityScope.getStore();
}

/**
 * A request could not start before its deadline: the limiter's queue was too long for the time the
 * request may wait. Nothing was sent. It is the local congestion of this process, not a statement
 * about the endpoint, so callers may retry later (or fail over to another endpoint), and the pool
 * does not count it against the endpoint's health.
 */
export class RpcQueueTimeoutError extends Error {
  readonly priority: RpcPriority;
  readonly waitedMs: number;

  constructor(priority: RpcPriority, waitedMs: number) {
    super(
      `RPC request queue timeout: ${priority} request could not start within ${waitedMs}ms; nothing was sent`,
    );
    this.name = "RpcQueueTimeoutError";
    this.priority = priority;
    this.waitedMs = waitedMs;
  }
}

export type RpcLimiterOptions = {
  /** Requests in flight at once, at least 1. */
  maxConcurrency: number;
  /** Requests started per second; 0 turns pacing off (the concurrency cap still applies). */
  requestsPerSecond: number;
  /** Longest a `monitor` request waits to start. */
  queueTimeoutMs: number;
  /** Longest an `execution` request waits to start. */
  executionQueueTimeoutMs: number;
  /** In-transport retries of an idempotent read answered with a rate-limit 429; 0 disables. */
  readRetries: number;
  /** Longest delay an in-transport retry is willing to wait, so a long `Retry-After` surfaces. */
  maxRetryDelayMs?: number;
  /** Token bucket depth: requests that may start together. Defaults to 1 (strict spacing). */
  burst?: number;
  /** Factor applied to the effective rate on a rate-limit response. */
  decreaseFactor?: number;
  /** Lowest effective rate, as a fraction of the configured one. */
  floorFraction?: number;
  /** No recovery step within this long of the last decrease. */
  recoveryHoldMs?: number;
  /** Each successful request after the hold adds this fraction of the configured rate. */
  recoveryStepFraction?: number;
  clock?: () => number;
};

export type RpcLimiterStatus = {
  queueDepth: number;
  inFlight: number;
  /** Starts per second now (after any decrease); 0 when pacing is off. */
  effectiveRate: number;
  configuredRate: number;
};

export type RpcLimiterObserver = {
  /** A request left the queue after `waitMs`. Called once per attempt that is sent. */
  onWait?(priority: RpcPriority, waitMs: number): void;
  /** A request was refused because it could not start in time. */
  onQueueTimeout?(priority: RpcPriority, waitMs: number): void;
};

/** Where a request stands in the queue; kept across a retry so it keeps its place and deadline. */
export type RpcQueueEntry = {
  readonly seq: number;
  readonly arrivedAt: number;
  readonly deadlineAt: number;
};

/** One request's right to be in flight. Report its end with exactly one method. */
export type RpcPermit = {
  readonly entry: RpcQueueEntry;
  readonly priority: RpcPriority;
  readonly startedAt: number;
  /** A valid response arrived: the effective rate may recover. */
  success(): void;
  /** The provider answered with a rate-limit response; `delayMs` is how long to hold all starts. */
  rateLimited(delayMs: number): void;
  /** The request ended some other way (an error or a quota response). */
  failed(): void;
  /** The request was never sent (a local refusal): its token goes back. */
  unsent(): void;
};

type Waiter = {
  readonly entry: RpcQueueEntry;
  readonly priority: RpcPriority;
  readonly enqueuedAt: number;
  readonly grant: (permit: RpcPermit) => void;
  readonly refuse: (error: RpcQueueTimeoutError) => void;
};

const PRIORITIES: readonly RpcPriority[] = ["execution", "monitor"];
const DEFAULT_MAX_RETRY_DELAY_MS = 5_000;

function requireInteger(value: number, minimum: number, maximum: number, what: string): void {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`RPC limiter ${what} must be an integer from ${minimum} to ${maximum}`);
  }
}

export class RpcLimiter {
  readonly #clock: () => number;
  readonly #maxConcurrency: number;
  readonly #configuredRate: number;
  readonly #burst: number;
  readonly #queueTimeoutMs: number;
  readonly #executionQueueTimeoutMs: number;
  readonly #decreaseFactor: number;
  readonly #floorRate: number;
  readonly #recoveryHoldMs: number;
  readonly #recoveryStep: number;
  readonly #observer: RpcLimiterObserver | undefined;
  readonly readRetries: number;
  readonly maxRetryDelayMs: number;
  readonly #queues: Record<RpcPriority, Waiter[]> = { execution: [], monitor: [] };
  #inFlight = 0;
  #tokens: number;
  #refilledAt: number;
  #effectiveRate: number;
  #pausedUntil = 0;
  #lastDecreaseAt = Number.NEGATIVE_INFINITY;
  #sequence = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: RpcLimiterOptions, observer?: RpcLimiterObserver) {
    requireInteger(options.maxConcurrency, 1, 1_000, "maximum concurrency");
    requireInteger(options.requestsPerSecond, 0, 100_000, "requests per second");
    requireInteger(options.queueTimeoutMs, 1, 3_600_000, "queue timeout");
    requireInteger(options.executionQueueTimeoutMs, 1, 3_600_000, "execution queue timeout");
    requireInteger(options.readRetries, 0, 10, "read retries");
    this.#clock = options.clock ?? Date.now;
    this.#maxConcurrency = options.maxConcurrency;
    this.#configuredRate = options.requestsPerSecond;
    this.#burst = options.burst ?? 1;
    requireInteger(this.#burst, 1, 1_000, "burst");
    this.#queueTimeoutMs = options.queueTimeoutMs;
    this.#executionQueueTimeoutMs = options.executionQueueTimeoutMs;
    this.readRetries = options.readRetries;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    requireInteger(this.maxRetryDelayMs, 0, 3_600_000, "maximum retry delay");
    this.#decreaseFactor = options.decreaseFactor ?? 0.5;
    if (!(this.#decreaseFactor > 0 && this.#decreaseFactor < 1)) {
      throw new Error("RPC limiter decrease factor must be between 0 and 1, exclusive");
    }
    const floorFraction = options.floorFraction ?? 0.2;
    if (!(floorFraction > 0 && floorFraction <= 1)) {
      throw new Error("RPC limiter floor fraction must be above 0 and at most 1");
    }
    this.#recoveryHoldMs = options.recoveryHoldMs ?? 5_000;
    requireInteger(this.#recoveryHoldMs, 0, 3_600_000, "recovery hold");
    const recoveryStepFraction = options.recoveryStepFraction ?? 0.05;
    if (!(recoveryStepFraction > 0 && recoveryStepFraction <= 1)) {
      throw new Error("RPC limiter recovery step must be above 0 and at most 1");
    }
    // A fractional floor keeps a 1 request/s keeper moving at a quarter of that, not stopped.
    this.#floorRate = Math.min(
      this.#configuredRate,
      Math.max(0.25, this.#configuredRate * floorFraction),
    );
    this.#recoveryStep = Math.max(0.05, this.#configuredRate * recoveryStepFraction);
    this.#effectiveRate = this.#configuredRate;
    this.#tokens = this.#burst;
    this.#refilledAt = this.#clock();
    this.#observer = observer;
  }

  now(): number {
    return this.#clock();
  }

  /** How long a request of this priority may wait to start. */
  queueTimeoutMs(priority: RpcPriority): number {
    return priority === "execution" ? this.#executionQueueTimeoutMs : this.#queueTimeoutMs;
  }

  status(): RpcLimiterStatus {
    return {
      queueDepth: this.#queues.execution.length + this.#queues.monitor.length,
      inFlight: this.#inFlight,
      effectiveRate: this.#effectiveRate,
      configuredRate: this.#configuredRate,
    };
  }

  /**
   * Waits for a turn. Resolves with a permit once a slot and a token are free, or rejects with
   * `RpcQueueTimeoutError` when the entry's deadline passes first. Pass the previous permit's
   * `entry` to retry: the request keeps its place in line and its original deadline.
   */
  acquire(priority: RpcPriority, entry?: RpcQueueEntry): Promise<RpcPermit> {
    const now = this.#clock();
    const own: RpcQueueEntry = entry ?? {
      seq: ++this.#sequence,
      arrivedAt: now,
      deadlineAt: now + this.queueTimeoutMs(priority),
    };
    return new Promise<RpcPermit>((grant, refuse) => {
      const queue = this.#queues[priority];
      const waiter: Waiter = { entry: own, priority, enqueuedAt: now, grant, refuse };
      // Keep each queue ordered by arrival, so a retried request is ahead of later arrivals.
      let index = queue.length;
      while (index > 0 && (queue[index - 1]?.entry.seq ?? 0) > own.seq) index -= 1;
      queue.splice(index, 0, waiter);
      this.#pump();
    });
  }

  #paced(): boolean {
    return this.#configuredRate > 0;
  }

  #refill(now: number): void {
    if (!this.#paced()) return;
    const elapsed = Math.max(0, now - this.#refilledAt);
    this.#refilledAt = now;
    this.#tokens = Math.min(this.#burst, this.#tokens + (elapsed * this.#effectiveRate) / 1_000);
  }

  #expire(now: number): void {
    for (const priority of PRIORITIES) {
      const queue = this.#queues[priority];
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        const waiter = queue[index];
        if (!waiter || waiter.entry.deadlineAt > now) continue;
        queue.splice(index, 1);
        const waited = now - waiter.entry.arrivedAt;
        this.#safely(() => this.#observer?.onQueueTimeout?.(priority, waited));
        waiter.refuse(new RpcQueueTimeoutError(priority, waited));
      }
    }
  }

  #earliestDeadline(): number | null {
    let earliest: number | null = null;
    for (const priority of PRIORITIES) {
      for (const waiter of this.#queues[priority]) {
        if (earliest === null || waiter.entry.deadlineAt < earliest)
          earliest = waiter.entry.deadlineAt;
      }
    }
    return earliest;
  }

  /** Wakes the pump at `wakeAt` or at the earliest queue deadline, whichever is first. */
  #arm(now: number, wakeAt: number | null): void {
    const deadline = this.#earliestDeadline();
    const candidates = [wakeAt, deadline].filter((value): value is number => value !== null);
    if (candidates.length === 0) return;
    const delay = Math.max(1, Math.ceil(Math.min(...candidates) - now));
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#pump();
    }, delay);
  }

  #pump(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    const now = this.#clock();
    this.#expire(now);
    for (;;) {
      const waiter = this.#queues.execution[0] ?? this.#queues.monitor[0];
      if (!waiter) return;
      if (this.#inFlight >= this.#maxConcurrency) {
        // A completion pumps again; the timer only enforces deadlines meanwhile.
        this.#arm(now, null);
        return;
      }
      if (now < this.#pausedUntil) {
        this.#arm(now, this.#pausedUntil);
        return;
      }
      this.#refill(now);
      if (this.#paced() && this.#tokens < 1) {
        this.#arm(now, now + ((1 - this.#tokens) * 1_000) / this.#effectiveRate);
        return;
      }
      this.#queues[waiter.priority].shift();
      if (this.#paced()) this.#tokens -= 1;
      this.#inFlight += 1;
      const waited = now - waiter.enqueuedAt;
      this.#safely(() => this.#observer?.onWait?.(waiter.priority, waited));
      waiter.grant(this.#permit(waiter, now));
    }
  }

  #permit(waiter: Waiter, startedAt: number): RpcPermit {
    let finished = false;
    const finish = (apply: (now: number) => void): void => {
      if (finished) return;
      finished = true;
      this.#inFlight -= 1;
      apply(this.#clock());
      this.#pump();
    };
    return {
      entry: waiter.entry,
      priority: waiter.priority,
      startedAt,
      success: () => finish((now) => this.#recover(now)),
      rateLimited: (delayMs) => finish((now) => this.#throttled(now, startedAt, delayMs)),
      failed: () => finish(() => undefined),
      unsent: () =>
        finish(() => {
          if (this.#paced()) this.#tokens = Math.min(this.#burst, this.#tokens + 1);
        }),
    };
  }

  #recover(now: number): void {
    if (!this.#paced() || this.#effectiveRate >= this.#configuredRate) return;
    if (now - this.#lastDecreaseAt < this.#recoveryHoldMs) return;
    this.#effectiveRate = Math.min(this.#configuredRate, this.#effectiveRate + this.#recoveryStep);
  }

  #throttled(now: number, startedAt: number, delayMs: number): void {
    this.#pausedUntil = Math.max(this.#pausedUntil, now + Math.max(0, delayMs));
    if (!this.#paced()) return;
    // Several requests sent together are answered together: they are one overload, so only a
    // request that started after the last decrease (and so saw the lowered rate) lowers it again.
    if (startedAt <= this.#lastDecreaseAt) return;
    this.#refill(now);
    this.#effectiveRate = Math.max(this.#floorRate, this.#effectiveRate * this.#decreaseFactor);
    this.#tokens = Math.min(this.#tokens, 0);
    this.#lastDecreaseAt = now;
  }

  #safely(call: () => void): void {
    try {
      call();
    } catch {
      // Instrumentation must never fail or delay a request.
    }
  }
}

/**
 * The limiters of one process, one per endpoint URL, so the read pool and the submit pool of the
 * same provider URL share one budget (the provider counts them together).
 */
export class RpcLimiterRegistry {
  readonly #limiters = new Map<string, { url: string; limiter: RpcLimiter }>();

  constructor(
    private readonly options: RpcLimiterOptions,
    private readonly observer?: RpcLimiterObserver,
  ) {
    // Fail at construction, not at the first request.
    new RpcLimiter(options);
  }

  forUrl(url: string): RpcLimiter {
    const key = new URL(url).toString();
    const existing = this.#limiters.get(key);
    if (existing) return existing.limiter;
    const limiter = new RpcLimiter(this.options, this.observer);
    this.#limiters.set(key, { url, limiter });
    return limiter;
  }

  /** The state of every endpoint's limiter, labelled the URL-free way (never the URL itself). */
  statuses(): Array<RpcLimiterStatus & { endpoint: string }> {
    return [...this.#limiters.values()].map(({ url, limiter }) => ({
      endpoint: endpointLabel(url),
      ...limiter.status(),
    }));
  }
}
