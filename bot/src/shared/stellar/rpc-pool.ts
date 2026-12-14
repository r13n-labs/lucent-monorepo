import { rpc } from "@stellar/stellar-sdk";

import { isRpcAvailabilityError, isRpcQueueTimeoutError } from "./rpc-failure.js";
import type { RpcLimiterRegistry } from "./rpc-limiter.js";
import {
  type RpcRequestObserver,
  type RpcRequestRecord,
  type RpcServerOptions,
  RpcTransportError,
  createRpcServer,
} from "./rpc-server.js";
import { RpcThrottle, type RpcThrottleOptions, type RpcThrottleStatus } from "./rpc-throttle.js";
import { validateRpcEndpoints, validateRpcUrl } from "./rpc-url.js";

export type RpcEndpoint = {
  url: string;
  server: rpc.Server;
};

export type RpcEndpointStatus = {
  url: string;
  healthy: boolean;
  failures: number;
  lastError: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  cooldownUntil: string | null;
  /** The provider's throttling of this endpoint; absent in hand-built statuses (treated as ok). */
  throttle?: RpcThrottleStatus;
};

export type RpcEndpointValue<T> = {
  endpoint: RpcEndpoint;
  value: T;
};

export type RpcPoolOptions = {
  requestTimeoutMs?: number;
  failureThreshold?: number;
  cooldownMs?: number;
  clock?: () => number;
  /** Receives one record per request any endpoint of this pool sends; see `RpcRequestObserver`. */
  observer?: RpcRequestObserver;
  /** Back-off tuning for provider throttling (HTTP 429, or 503 with Retry-After). */
  throttle?: RpcThrottleOptions;
  /**
   * Also derive an endpoint's health from every request that crosses its transport, including the
   * ones the executors send through `serverFor`, not only from the pool's own operations. For the
   * pinned submit endpoint, whose traffic is mostly that of its executor.
   */
  trackTransportHealth?: boolean;
  /**
   * The process's request limiters. This pool takes its endpoints' limiters from it by URL, so a
   * read pool and a submit pool of the same provider URL share one budget. Without it, requests
   * leave unpaced.
   */
  limiters?: RpcLimiterRegistry;
};

const TRANSPORT_FAILURES: ReadonlySet<RpcRequestRecord["outcome"]> = new Set([
  "timeout",
  "network",
  "oversize",
  "malformed",
  "http_5xx",
  "http_429",
]);

export class RpcPool {
  readonly #endpoints: RpcEndpoint[];
  readonly #status = new Map<string, RpcEndpointStatus>();
  readonly #throttles = new Map<string, RpcThrottle>();
  readonly #availabilityFailures = new Map<string, number>();
  readonly #servers = new Map<string, rpc.Server>();
  /** The same transports as `#servers` (one gate, limiter and counters) with execution priority. */
  readonly #executionServers = new Map<string, rpc.Server>();
  /** Consecutive transport-level failures per endpoint, when `trackTransportHealth` is set. */
  readonly #transportFailures = new Map<string, number>();
  readonly #trackTransportHealth: boolean;
  readonly #requestTimeoutMs: number;
  readonly #failureThreshold: number;
  readonly #cooldownMs: number;
  readonly #clock: () => number;

  constructor(
    urls: readonly string[],
    headers: Record<string, string> = {},
    options: RpcPoolOptions = {},
  ) {
    if (urls.length === 0) throw new Error("RpcPool requires at least one endpoint");
    validateRpcEndpoints(urls, "RPC endpoints");
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.#failureThreshold = options.failureThreshold ?? 2;
    this.#cooldownMs = options.cooldownMs ?? 30_000;
    this.#clock = options.clock ?? Date.now;
    this.#trackTransportHealth = options.trackTransportHealth ?? false;
    if (
      !Number.isInteger(this.#requestTimeoutMs) ||
      this.#requestTimeoutMs < 250 ||
      this.#requestTimeoutMs > 120_000
    ) {
      throw new Error("RPC request timeout must be between 250 and 120000 ms");
    }
    if (!Number.isInteger(this.#failureThreshold) || this.#failureThreshold < 1) {
      throw new Error("RPC failure threshold must be a positive integer");
    }
    if (!Number.isInteger(this.#cooldownMs) || this.#cooldownMs < 0) {
      throw new Error("RPC cooldown must be a non-negative integer");
    }
    this.#endpoints = urls.map((url) => {
      const parsed = validateRpcUrl(url, "RPC endpoints");
      // One gate per endpoint, in the transport, so every caller of the endpoint backs off together
      // and a single configured endpoint is protected too (the circuit breaker never removes it).
      const throttle = new RpcThrottle({ clock: this.#clock, ...options.throttle });
      this.#throttles.set(url, throttle);
      const limiter = options.limiters?.forUrl(url);
      const transport = {
        url,
        allowHttp: parsed.protocol === "http:",
        headers,
        timeoutMs: this.#requestTimeoutMs,
        throttle,
        ...(limiter ? { limiter } : {}),
        ...(options.observer || this.#trackTransportHealth
          ? {
              observer: (record: RpcRequestRecord) => {
                if (this.#trackTransportHealth) this.#observeTransport(url, record);
                options.observer?.(record);
              },
            }
          : {}),
      };
      const server = createRpcServer(transport);
      this.#servers.set(url, server);
      this.#executionServers.set(url, createRpcServer({ ...transport, priority: "execution" }));
      const endpoint = {
        url,
        server,
      };
      this.#status.set(url, {
        url,
        healthy: true,
        failures: 0,
        lastError: null,
        lastSuccessAt: null,
        lastFailureAt: null,
        cooldownUntil: null,
      });
      this.#availabilityFailures.set(url, 0);
      return endpoint;
    });
  }

  async withEndpoint<T>(
    operation: string,
    callback: (endpoint: RpcEndpoint) => Promise<T>,
  ): Promise<T> {
    const errors: Error[] = [];
    for (const endpoint of this.#candidates(1)) {
      try {
        const value = await callback(endpoint);
        this.#recordSuccess(endpoint.url);
        return value;
      } catch (error) {
        const normalized = normalizeError(error);
        errors.push(normalized);
        this.#recordFailure(endpoint.url, normalized);
      }
    }
    const details = errors
      .map((error) => error.message)
      .filter(Boolean)
      .join("; ");
    throw new AggregateError(
      errors,
      `${operation} failed on every configured read RPC${details ? `: ${details}` : ""}`,
    );
  }

  async queryEndpoints<T>(
    operation: string,
    minimumSuccesses: number,
    callback: (endpoint: RpcEndpoint) => Promise<T>,
  ): Promise<RpcEndpointValue<T>[]> {
    if (!Number.isInteger(minimumSuccesses) || minimumSuccesses < 1) {
      throw new Error("RPC query minimum successes must be a positive integer");
    }
    if (minimumSuccesses > this.#endpoints.length) {
      throw new Error("RPC query minimum successes exceeds the configured endpoint count");
    }
    const candidates = this.#candidates(minimumSuccesses);
    const results = await Promise.allSettled(
      candidates.map(async (endpoint) => ({
        endpoint,
        value: await callback(endpoint),
      })),
    );
    const values: RpcEndpointValue<T>[] = [];
    const errors: Error[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") {
        this.#recordSuccess(result.value.endpoint.url);
        values.push(result.value);
      } else {
        const normalized = normalizeError(result.reason);
        errors.push(normalized);
        const endpoint = candidates[index];
        if (endpoint) this.#recordFailure(endpoint.url, normalized);
      }
    }
    if (values.length < minimumSuccesses) {
      const details = errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ");
      throw new AggregateError(
        errors,
        `${operation} reached ${values.length}/${minimumSuccesses} required RPC responses${details ? `: ${details}` : ""}`,
      );
    }
    return values;
  }

  async probeAll(): Promise<RpcEndpointStatus[]> {
    await Promise.all(
      this.#endpoints.map(async (endpoint) => {
        try {
          // Healthy means the RPC explicitly said so, not that the call did not throw.
          const health: unknown = await endpoint.server.getHealth();
          if (!isHealthyResponse(health)) {
            throw new RpcTransportError("malformed", "RPC getHealth did not report status healthy");
          }
          this.#recordSuccess(endpoint.url);
        } catch (error) {
          const normalized = normalizeError(error);
          this.#recordFailure(endpoint.url, normalized, true);
        }
      }),
    );
    return this.statuses();
  }

  statuses(): RpcEndpointStatus[] {
    return [...this.#status.values()].map((status) => {
      const throttle = this.#throttles.get(status.url)?.status();
      const transportDown =
        (this.#transportFailures.get(status.url) ?? 0) >= this.#failureThreshold;
      return {
        ...status,
        healthy: status.healthy && !transportDown,
        ...(throttle ? { throttle } : {}),
      };
    });
  }

  /**
   * The `rpc.Server` of one configured endpoint, for a client that must share this endpoint's
   * transport state (throttle gate, request counters, health) instead of building its own, such as
   * a transaction executor pinned to the submit endpoint. Matching ignores URL normalization.
   */
  serverFor(url: string): rpc.Server {
    return this.#serverIn(this.#servers, url);
  }

  /**
   * Like `serverFor`, for the clients that act on chain (the executors): the same transport, gate,
   * limiter and counters, with every request queued at `execution` priority unless a
   * `runWithRpcPriority` scope says otherwise. This is the pool's priority-scoped client: the
   * executor needs no flag on any of its calls.
   */
  executionServerFor(url: string): rpc.Server {
    return this.#serverIn(this.#executionServers, url);
  }

  #serverIn(servers: Map<string, rpc.Server>, url: string): rpc.Server {
    const exact = servers.get(url);
    if (exact) return exact;
    const normalized = new URL(url).toString();
    for (const [candidate, server] of servers) {
      if (new URL(candidate).toString() === normalized) return server;
    }
    throw new Error("RPC pool has no endpoint for the requested URL");
  }

  #observeTransport(url: string, record: RpcRequestRecord): void {
    if (record.outcome === "ok" || record.outcome === "rpc_error") {
      this.#transportFailures.set(url, 0);
    } else if (TRANSPORT_FAILURES.has(record.outcome)) {
      this.#transportFailures.set(url, (this.#transportFailures.get(url) ?? 0) + 1);
    }
  }

  get size(): number {
    return this.#endpoints.length;
  }

  #candidates(minimumCount: number): RpcEndpoint[] {
    const now = this.#clock();
    const available = this.#endpoints.filter((endpoint) => {
      const cooldownUntil = this.#status.get(endpoint.url)?.cooldownUntil;
      return cooldownUntil === null || Date.parse(cooldownUntil ?? "") <= now;
    });
    return available.length >= minimumCount ? available : this.#endpoints;
  }

  #recordSuccess(url: string): void {
    this.#availabilityFailures.set(url, 0);
    this.#status.set(url, {
      url,
      healthy: true,
      failures: 0,
      lastError: null,
      lastSuccessAt: new Date(this.#clock()).toISOString(),
      lastFailureAt: this.#status.get(url)?.lastFailureAt ?? null,
      cooldownUntil: null,
    });
  }

  #recordFailure(url: string, error: Error, forceUnhealthy = false): void {
    const previous = this.#status.get(url);
    const failures = (previous?.failures ?? 0) + 1;
    // A request that never left this process's own queue says nothing about the endpoint's health.
    const transportFailure = isTransportError(error) && !isRpcQueueTimeoutError(error);
    const availabilityFailure = forceUnhealthy || transportFailure;
    const availabilityFailures = availabilityFailure
      ? (this.#availabilityFailures.get(url) ?? 0) + 1
      : 0;
    this.#availabilityFailures.set(url, availabilityFailures);
    const opensCircuit = availabilityFailure && availabilityFailures >= this.#failureThreshold;
    const now = this.#clock();
    this.#status.set(url, {
      url,
      healthy: !availabilityFailure,
      failures,
      lastError: error.message,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
      lastFailureAt: new Date(now).toISOString(),
      cooldownUntil: opensCircuit ? new Date(now + this.#cooldownMs).toISOString() : null,
    });
  }
}

function isHealthyResponse(value: unknown): boolean {
  return (
    typeof value === "object" && value !== null && "status" in value && value.status === "healthy"
  );
}

function normalizeError(error: unknown): Error {
  if (error instanceof Error && error.message) return error;
  try {
    const serialized = JSON.stringify(error, (_key, value) =>
      typeof value === "bigint" ? value.toString() : value,
    );
    return new Error(serialized && serialized !== "{}" ? serialized : String(error));
  } catch {
    return new Error(String(error));
  }
}

function isTransportError(error: Error): boolean {
  if (isRpcAvailabilityError(error)) return true;
  return /ECONN|ENOTFOUND|fetch failed|network|timeout|timed out|HTTP [45]\d\d/i.test(
    `${error.name} ${error.message}`,
  );
}

/**
 * The submit-endpoint client of an executor: the shared one from `pool` when the process has a
 * submit pool, so that executor traffic, probes, metrics and readiness all see one transport
 * state, queued at execution priority; otherwise a private client (one-shot commands and tests,
 * which have no readiness).
 */
export function submitRpcServer(pool: RpcPool | undefined, own: RpcServerOptions): rpc.Server {
  return pool
    ? pool.executionServerFor(own.url)
    : createRpcServer({ priority: "execution", ...own });
}
