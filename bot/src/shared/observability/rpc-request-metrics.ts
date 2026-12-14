import { Counter, Gauge, Histogram, type Registry } from "prom-client";

import type { RpcLimiterObserver, RpcLimiterRegistry } from "../stellar/rpc-limiter.js";
import type { RpcEndpointStatus } from "../stellar/rpc-pool.js";
import type { RpcRequestObserver } from "../stellar/rpc-server.js";
import { endpointLabel } from "../stellar/rpc-url.js";

export type RpcRole = "read" | "submit";

/**
 * Per-keeper Prometheus counters for every JSON-RPC request that reaches the transport.
 *
 * Labels are a closed set (`service`, `role`, JSON-RPC `method`, `outcome`): no URL, key, header or
 * message ever becomes a label value. `prefix` follows each keeper's existing metric naming
 * (`lucent_rpc`, `lucent_redemption_rpc`, `lucent_ttl_rpc`).
 */
export class RpcRequestMetrics {
  readonly #requests: Counter;
  readonly #bytes: Counter;
  readonly #rateLimited: Gauge;
  readonly #quotaExhausted: Gauge;
  readonly #backoffSeconds: Gauge;
  readonly #queueWait: Histogram;
  readonly #queueRejected: Counter;
  #limiters: RpcLimiterRegistry | null = null;

  constructor(
    registry: Registry,
    private readonly service: string,
    prefix: string,
  ) {
    this.#requests = new Counter({
      name: `${prefix}_requests_total`,
      help: "JSON-RPC requests sent to the Soroban RPC by method and outcome",
      labelNames: ["service", "role", "method", "outcome"],
      registers: [registry],
    });
    this.#bytes = new Counter({
      name: `${prefix}_response_bytes_total`,
      help: "Response bytes received from the Soroban RPC by method (wire size when known)",
      labelNames: ["service", "role", "method"],
      registers: [registry],
    });
    this.#rateLimited = new Gauge({
      name: `${prefix}_rate_limited`,
      help: "Whether the RPC provider is throttling this endpoint and requests are backing off",
      labelNames: ["service", "role", "endpoint"],
      registers: [registry],
    });
    this.#quotaExhausted = new Gauge({
      name: `${prefix}_quota_exhausted`,
      help: "Whether the RPC provider reports the plan quota as exhausted for this endpoint",
      labelNames: ["service", "role", "endpoint"],
      registers: [registry],
    });
    this.#backoffSeconds = new Gauge({
      name: `${prefix}_backoff_seconds`,
      help: "Seconds until the next recovery request is allowed to this throttled endpoint",
      labelNames: ["service", "role", "endpoint"],
      registers: [registry],
    });
    this.#queueWait = new Histogram({
      name: `${prefix}_limiter_wait_seconds`,
      help: "Time an RPC request waited in the client-side limiter before it was sent, by priority",
      labelNames: ["service", "priority"],
      buckets: [0.005, 0.05, 0.2, 0.5, 1, 2, 3, 5, 10, 15, 30],
      registers: [registry],
    });
    this.#queueRejected = new Counter({
      name: `${prefix}_limiter_rejected_total`,
      help: "RPC requests refused because they could not start before their queue deadline (nothing was sent)",
      labelNames: ["service", "priority"],
      registers: [registry],
    });
    // Both gauges read the limiters when scraped, so they are current and need no recording call.
    const serviceLabel = this.service;
    const limiters = (): RpcLimiterRegistry | null => this.#limiters;
    new Gauge({
      name: `${prefix}_limiter_queue_depth`,
      help: "RPC requests waiting in the client-side limiter for a turn to be sent",
      labelNames: ["service", "endpoint"],
      registers: [registry],
      collect() {
        for (const status of limiters()?.statuses() ?? []) {
          this.set({ service: serviceLabel, endpoint: status.endpoint }, status.queueDepth);
        }
      },
    });
    new Gauge({
      name: `${prefix}_limiter_effective_rate`,
      help: "Requests per second the client-side limiter currently allows (0 when pacing is off); below the configured rate after a provider rate-limit response",
      labelNames: ["service", "endpoint"],
      registers: [registry],
      collect() {
        for (const status of limiters()?.statuses() ?? []) {
          this.set({ service: serviceLabel, endpoint: status.endpoint }, status.effectiveRate);
        }
      },
    });
  }

  /** Publishes the queue depth and effective rate of the process's limiters (URL-free labels). */
  observeLimiters(limiters: RpcLimiterRegistry): void {
    this.#limiters = limiters;
  }

  /** The observer to build the process's `RpcLimiterRegistry` with: wait times and refusals. */
  limiterObserver(): RpcLimiterObserver {
    return {
      onWait: (priority, waitMs) =>
        this.#queueWait.observe({ service: this.service, priority }, waitMs / 1_000),
      onQueueTimeout: (priority) => this.#queueRejected.inc({ service: this.service, priority }),
    };
  }

  /** Publishes each endpoint's throttle state; the endpoint label is the hashed, URL-free one. */
  recordThrottle(statuses: readonly RpcEndpointStatus[], role: RpcRole, now = Date.now()): void {
    for (const status of statuses) {
      const labels = { service: this.service, role, endpoint: endpointLabel(status.url) };
      const state = status.throttle?.state ?? "ok";
      const retryAt = status.throttle?.retryAt ? Date.parse(status.throttle.retryAt) : now;
      this.#rateLimited.set(labels, state === "ok" ? 0 : 1);
      this.#quotaExhausted.set(labels, state === "quota_exhausted" ? 1 : 0);
      this.#backoffSeconds.set(labels, state === "ok" ? 0 : Math.max(0, (retryAt - now) / 1_000));
    }
  }

  /** An observer to hand to `RpcPool`/`createRpcServer` for the given pool role. */
  observer(role: RpcRole): RpcRequestObserver {
    return (record) => {
      this.#requests.inc({
        service: this.service,
        role,
        method: record.method,
        outcome: record.outcome,
      });
      if (record.responseBytes > 0) {
        this.#bytes.inc(
          { service: this.service, role, method: record.method },
          record.responseBytes,
        );
      }
    };
  }
}
