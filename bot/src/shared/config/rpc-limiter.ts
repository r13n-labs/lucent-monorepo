import { z } from "zod";

import type { RpcLimiterOptions } from "../stellar/rpc-limiter.js";

/**
 * What a keeper configures about pacing its requests to the RPC endpoint (see `RpcLimiter`). Each
 * keeper reads these from its own prefixed variables, so three keepers on one provider plan can
 * each take a share of its per-second limit: the shares must add up to less than the plan's limit.
 */
export type RpcLimiterConfig = Omit<RpcLimiterOptions, "clock">;

/** Per-keeper defaults, chosen so that the three keepers together fit a 10 requests/s plan. */
export type RpcLimiterDefaults = { maxConcurrency: number; requestsPerSecond: number };

/** The zod fields of the limiter variables; each keeper binds them to its own variable names. */
export function rpcLimiterFields(defaults: RpcLimiterDefaults) {
  return {
    maxConcurrency: z.coerce.number().int().min(1).max(64).default(defaults.maxConcurrency),
    requestsPerSecond: z.coerce
      .number()
      .int()
      .min(0)
      .max(1_000)
      .default(defaults.requestsPerSecond),
    queueTimeoutMs: z.coerce.number().int().min(100).max(300_000).default(15_000),
    // Capped low on purpose: a request that acts on chain may wait this long for each step between
    // sampling the ledger time and signing, and the transaction's validity window is 30 s at the
    // shortest.
    executionQueueTimeoutMs: z.coerce.number().int().min(100).max(10_000).default(3_000),
    readRetries: z.coerce.number().int().min(0).max(5).default(2),
  };
}

export function resolveRpcLimiterConfig(parsed: RpcLimiterConfig): RpcLimiterConfig {
  return {
    maxConcurrency: parsed.maxConcurrency,
    requestsPerSecond: parsed.requestsPerSecond,
    queueTimeoutMs: parsed.queueTimeoutMs,
    executionQueueTimeoutMs: parsed.executionQueueTimeoutMs,
    readRetries: parsed.readRetries,
  };
}
