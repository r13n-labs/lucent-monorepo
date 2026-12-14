import { createHash, timingSafeEqual } from "node:crypto";

import Fastify, { type FastifyInstance } from "fastify";

import { I128_MAX } from "../../shared/domain/precision.js";
import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import { throttleReadinessReason } from "../../shared/stellar/rpc-throttle.js";
import type { RedemptionAppConfig } from "../config/schema.js";
import type { RedemptionAttempt } from "../domain/attempt.js";
import type { RedemptionCycle } from "../domain/cycle.js";
import type { Ed25519Signer } from "../ports/ed25519-signer.js";
import type { RedemptionReader } from "../ports/redemption-reader.js";
import type { RedemptionMonitor } from "../services/monitor.js";
import { redemptionExecutionBlockers } from "../services/readiness.js";
import type { RedemptionControl } from "../storage/sqlite-store.js";
import type { RedemptionMetrics } from "./metrics.js";

export type RedemptionAutomationController = {
  status(): unknown;
  listHistory(limit?: number): Array<RedemptionAttempt | RedemptionCycle>;
  pause(): RedemptionControl;
  resume(): RedemptionControl;
  approveOnce(): RedemptionControl;
};

function publicJson<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_key, nested) =>
      typeof nested === "bigint" ? nested.toString() : nested,
    ),
  ) as T;
}

function publicAttempt(attempt: RedemptionAttempt): unknown {
  const {
    preflightJson,
    signedEnvelopeXdr,
    simulationResultJson,
    submissionResponseJson,
    ...safe
  } = attempt;
  return {
    ...safe,
    preflightPersisted: preflightJson.length > 0,
    signedEnvelopePersisted: signedEnvelopeXdr !== null,
    simulationResultPersisted: simulationResultJson !== null,
    submissionResponsePersisted: submissionResponseJson !== null,
  };
}

function publicCycle(cycle: RedemptionCycle): unknown {
  const sanitizeQuote = (quote: RedemptionCycle["plan"]["buyQuote"] | null) =>
    quote ? { ...quote, swapChainXdr: quote.swapChainXdr ? "[persisted]" : null } : null;
  return {
    ...cycle,
    plan: {
      ...cycle.plan,
      buyQuote: sanitizeQuote(cycle.plan.buyQuote),
      initialSellQuote: sanitizeQuote(cycle.plan.initialSellQuote),
      activeSellQuote: sanitizeQuote(cycle.plan.activeSellQuote),
    },
  };
}

function publicHistory(item: RedemptionAttempt | RedemptionCycle): unknown {
  return "preflightJson" in item ? publicAttempt(item) : publicCycle(item);
}

function validBearerToken(authorization: string | undefined, expected: string): boolean {
  const prefix = "Bearer ";
  const supplied = authorization?.startsWith(prefix) ? authorization.slice(prefix.length) : "";
  const suppliedHash = createHash("sha256").update(supplied).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return supplied.length > 0 && timingSafeEqual(suppliedHash, expectedHash);
}

export function redemptionReadiness(
  monitor: RedemptionMonitor,
  rpcPool: RpcPool,
  maxSnapshotAgeMs: number,
  maximumFee: bigint,
  resolutionRpcQuorum = 1,
): { ready: boolean; reasons: string[] } {
  const status = monitor.status();
  const reasons: string[] = [];
  if (!status.running) reasons.push("redemption monitor is not running");
  const readStatuses = rpcPool.statuses();
  const throttled = throttleReadinessReason(readStatuses);
  if (throttled) reasons.push(throttled);
  const healthyReadRpcs = readStatuses.filter((endpoint) => endpoint.healthy).length;
  if (healthyReadRpcs < resolutionRpcQuorum) {
    reasons.push(
      resolutionRpcQuorum === 1
        ? "no healthy read RPC endpoint"
        : "healthy read RPC count is below the configured resolution quorum",
    );
  }
  if (!status.snapshot || !status.lastSuccessAt) {
    reasons.push("no successful redemption snapshot is available");
  } else {
    if (Date.now() - Date.parse(status.lastSuccessAt) > maxSnapshotAgeMs) {
      reasons.push("redemption snapshot is stale");
    }
    reasons.push(...redemptionExecutionBlockers(status.snapshot, maximumFee));
  }
  if (status.lastError) reasons.push("latest redemption refresh failed");
  return { ready: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export function buildRedemptionApi(input: {
  config: RedemptionAppConfig;
  monitor: RedemptionMonitor;
  reader: RedemptionReader;
  metrics: RedemptionMetrics;
  rpcPool: RpcPool;
  submitRpcPool?: RpcPool;
  signer?: Ed25519Signer;
  automation?: RedemptionAutomationController;
}): FastifyInstance {
  const app = Fastify({
    logger: {
      level: input.config.runtime.logLevel,
      base: {
        service: "lucent-redemption-bot",
        environment: input.config.runtime.environment,
        network: input.config.deployment.networkName,
      },
    },
  });

  app.get("/health/live", async () => ({ status: "live" }));
  app.get("/health/ready", async (_request, reply) => {
    const result = redemptionReadiness(
      input.monitor,
      input.rpcPool,
      input.config.runtime.maxSnapshotAgeMs,
      input.config.runtime.maximumFee,
      input.config.runtime.resolutionRpcQuorum,
    );
    if (
      input.config.runtime.executionEnabled &&
      input.submitRpcPool &&
      !input.submitRpcPool.statuses().some((endpoint) => endpoint.healthy)
    ) {
      result.ready = false;
      result.reasons.push("redemption submit RPC is not ready");
    }
    // The executors send through this pool's client, so a 429 they receive shows here at once.
    const submitThrottled = input.submitRpcPool
      ? throttleReadinessReason(input.submitRpcPool.statuses())
      : null;
    if (submitThrottled) {
      result.ready = false;
      result.reasons.push(`submit ${submitThrottled}`);
    }
    if (input.signer) {
      try {
        await input.signer.assertReady();
      } catch {
        result.ready = false;
        result.reasons.push("redemption signer is not ready");
      }
    }
    return reply.code(result.ready ? 200 : 503).send({
      status: result.ready ? "ready" : "not-ready",
      reasons: result.reasons,
      // Non-blocking: the lens is an optimization, and a keeper that fell back is still correct.
      notes: input.reader.monitoringNotes?.() ?? [],
    });
  });
  app.get("/metrics", async (_request, reply) => {
    input.metrics.recordRpcStatuses(input.rpcPool.statuses(), "read");
    if (input.submitRpcPool) {
      input.metrics.recordRpcStatuses(input.submitRpcPool.statuses(), "submit");
    }
    return reply
      .type(input.metrics.registry.contentType)
      .send(await input.metrics.registry.metrics());
  });
  app.get("/v1/redemption/status", async () => {
    const status = input.monitor.status();
    const blockers = status.snapshot
      ? redemptionExecutionBlockers(status.snapshot, input.config.runtime.maximumFee)
      : ["no successful redemption snapshot is available"];
    return publicJson({
      running: status.running,
      refreshing: status.refreshing,
      lastSuccessAt: status.lastSuccessAt,
      lastError: status.lastError,
      executionEnabled: input.config.runtime.executionEnabled,
      submitEnabled: input.config.runtime.submitEnabled,
      fundingMode: input.config.runtime.fundingMode,
      cycleExecutionEnabled: input.config.runtime.cycleExecutionEnabled,
      signerBackend: input.config.runtime.signerBackend,
      signerPublicKey: input.config.runtime.signerPublicKey,
      configuredAmount: input.config.runtime.amount,
      maximumFeeBps: input.config.runtime.maximumFeeBps,
      latestLedger: status.snapshot?.ledger ?? null,
      blockers,
    });
  });
  if (input.automation) {
    const automation = input.automation;
    const operatorToken = input.config.runtime.operatorToken;
    if (!operatorToken) throw new Error("redemption automation API requires an operator token");

    const authorize = (authorization: string | undefined): boolean =>
      validBearerToken(authorization, operatorToken);

    app.get("/v1/redemption/automation", async () => publicJson(automation.status()));
    if (input.config.runtime.fundingMode === "prefunded") {
      app.get<{ Querystring: { limit?: string } }>(
        "/v1/redemption/attempts",
        async (request, reply) => {
          const limit = Number(request.query.limit ?? "20");
          if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
            return reply.code(400).send({ error: "limit must be an integer between 1 and 100" });
          }
          return publicJson(automation.listHistory(limit).map(publicHistory));
        },
      );
    } else {
      app.get<{ Querystring: { limit?: string } }>(
        "/v1/redemption/cycles",
        async (request, reply) => {
          const limit = Number(request.query.limit ?? "20");
          if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
            return reply.code(400).send({ error: "limit must be an integer between 1 and 100" });
          }
          return publicJson(automation.listHistory(limit).map(publicHistory));
        },
      );
    }

    app.post("/v1/redemption/control/pause", async (request, reply) => {
      if (!authorize(request.headers.authorization)) {
        return reply.code(401).send({ error: "unauthorized" });
      }
      const control = automation.pause();
      return publicJson({ control, status: automation.status() });
    });
    app.post("/v1/redemption/control/resume", async (request, reply) => {
      if (!authorize(request.headers.authorization)) {
        return reply.code(401).send({ error: "unauthorized" });
      }
      const control = automation.resume();
      return publicJson({ control, status: automation.status() });
    });
    app.post("/v1/redemption/control/approve", async (request, reply) => {
      if (!authorize(request.headers.authorization)) {
        return reply.code(401).send({ error: "unauthorized" });
      }
      try {
        const control = automation.approveOnce();
        return publicJson({ control, status: automation.status() });
      } catch (error) {
        return reply.code(409).send({
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }
  app.get<{ Querystring: { amount_base_units?: string } }>(
    "/v1/redemption/quote",
    async (request, reply) => {
      const rawAmount = request.query.amount_base_units;
      if (!rawAmount) {
        const snapshot = input.monitor.status().snapshot;
        return snapshot
          ? publicJson({
              ...snapshot,
              executionBlockers: redemptionExecutionBlockers(
                snapshot,
                input.config.runtime.maximumFee,
              ),
            })
          : reply.code(503).send({ error: "no redemption snapshot is available" });
      }
      let amount: bigint;
      try {
        amount = BigInt(rawAmount);
      } catch {
        return reply.code(400).send({ error: "amount_base_units must be an integer" });
      }
      if (amount <= 0n || amount > I128_MAX) {
        return reply.code(400).send({ error: "amount_base_units must be a positive i128" });
      }
      try {
        const snapshot = await input.reader.readSnapshot(amount);
        return publicJson({
          ...snapshot,
          executionBlockers: redemptionExecutionBlockers(snapshot, input.config.runtime.maximumFee),
        });
      } catch (error) {
        request.log.warn(
          { error: error instanceof Error ? error.message : String(error) },
          "on-demand redemption quote failed",
        );
        return reply.code(502).send({ error: "redemption contract read failed" });
      }
    },
  );

  return app;
}
