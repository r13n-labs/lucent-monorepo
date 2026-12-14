import { createHash, timingSafeEqual } from "node:crypto";

import Fastify, { type FastifyInstance } from "fastify";

import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import { throttleReadinessReason } from "../../shared/stellar/rpc-throttle.js";
import type { TtlAppConfig } from "../config/types.js";
import type { TtlRenewalAttempt } from "../domain/renewal-attempt.js";
import { TtlRenewalPlanner } from "../domain/renewal-plan.js";
import type { TtlHealthState, TtlTargetKind } from "../domain/ttl-target.js";
import type { TtlAuditService } from "../services/audit-service.js";
import { ttlNetworkFingerprint } from "../services/renewal-execution-service.js";
import type { TtlControl, TtlSqliteStore } from "../storage/sqlite-store.js";
import type { TtlMetrics } from "./metrics.js";

export type TtlAutomationController = {
  status(): { paused: boolean; policyReady: boolean; policyBlockers: string[] };
  listHistory(limit?: number): TtlRenewalAttempt[];
  pause(): TtlControl;
  resume(): TtlControl | Promise<TtlControl>;
};

function publicJson<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_key, nested) =>
      typeof nested === "bigint" ? nested.toString() : nested,
    ),
  ) as T;
}

function publicAttempt(attempt: TtlRenewalAttempt): unknown {
  const {
    sourceAccount: _sourceAccount,
    preflightJson,
    simulationResultJson,
    signedEnvelopeXdr,
    transactionHash: _transactionHash,
    submissionResponseJson,
    postconditionJson,
    ledgerKeys,
    ...safe
  } = attempt;
  return {
    ...safe,
    ledgerKeyCount: ledgerKeys.length,
    preflightPersisted: preflightJson.length > 0,
    simulationResultPersisted: simulationResultJson !== null,
    signedEnvelopePersisted: signedEnvelopeXdr !== null,
    submissionResponsePersisted: submissionResponseJson !== null,
    postconditionPersisted: postconditionJson !== null,
  };
}

function validBearerToken(authorization: string | undefined, expected: string): boolean {
  const prefix = "Bearer ";
  const supplied = authorization?.startsWith(prefix) ? authorization.slice(prefix.length) : "";
  const suppliedHash = createHash("sha256").update(supplied).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return supplied.length > 0 && timingSafeEqual(suppliedHash, expectedHash);
}

export function ttlReadiness(
  service: TtlAuditService,
  rpcPool: Pick<RpcPool, "statuses">,
  maxSnapshotAgeMs: number,
  resolutionRpcQuorum = 1,
): { ready: boolean; reasons: string[] } {
  const status = service.status();
  const reasons: string[] = [];
  if (!status.running) reasons.push("TTL auditor is not running");
  const readStatuses = rpcPool.statuses();
  const throttled = throttleReadinessReason(readStatuses);
  if (throttled) reasons.push(throttled);
  const healthyReadRpcs = readStatuses.filter((endpoint) => endpoint.healthy).length;
  if (healthyReadRpcs < resolutionRpcQuorum) {
    reasons.push(
      resolutionRpcQuorum === 1
        ? "no healthy TTL read RPC endpoint"
        : "healthy TTL read RPC count is below the configured resolution quorum",
    );
  }
  if (!status.snapshot || !status.lastSuccessAt) {
    reasons.push("no successful TTL audit is available");
  } else {
    if (Date.now() - Date.parse(status.lastSuccessAt) > maxSnapshotAgeMs) {
      reasons.push("TTL audit is stale");
    }
    if (!status.snapshot.staticInventoryComplete) {
      reasons.push("static TTL inventory is incomplete");
    }
    if (status.snapshot.persistentCoverage !== "complete") {
      reasons.push("persistent TTL inventory is incomplete");
    }
    if (
      status.snapshot.targets.some(
        (target) =>
          target.state === "critical" ||
          target.state === "missing" ||
          target.state === "incompatible",
      )
    ) {
      reasons.push("one or more TTL targets require immediate attention");
    }
  }
  if (status.lastError) reasons.push("latest TTL audit failed");
  return { ready: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export function buildTtlApi(input: {
  config: TtlAppConfig;
  service: TtlAuditService;
  metrics: TtlMetrics;
  rpcPool: RpcPool;
  submitRpcPool?: RpcPool;
  signer?: { assertReady(): Promise<void> };
  signerBalance?: () => Promise<bigint>;
  minimumSignerBalanceStroops?: bigint;
  automation?: TtlAutomationController;
  store?: TtlSqliteStore;
}): FastifyInstance {
  const app = Fastify({
    logger: {
      level: input.config.runtime.logLevel,
      base: {
        service: "lucent-ttl-bot",
        environment: input.config.runtime.environment,
        network: input.config.deployment.networkName,
      },
    },
  });

  app.get("/health/live", async () => ({ status: "live" }));
  app.get("/health/ready", async (_request, reply) => {
    const result = ttlReadiness(
      input.service,
      input.rpcPool,
      input.config.runtime.maxSnapshotAgeMs,
      input.config.runtime.resolutionRpcQuorum,
    );
    const reasons = [...result.reasons];
    if (input.automation) {
      const automation = input.automation.status();
      if (automation.paused) reasons.push("TTL automation is paused");
      if (!automation.policyReady) reasons.push(...automation.policyBlockers);
      if (!input.submitRpcPool?.statuses().some((endpoint) => endpoint.healthy)) {
        reasons.push("pinned TTL submit RPC is unavailable");
      }
      // The executor sends through this pool's client, so a 429 it receives shows here at once.
      const submitThrottled = input.submitRpcPool
        ? throttleReadinessReason(input.submitRpcPool.statuses())
        : null;
      if (submitThrottled) reasons.push(`submit ${submitThrottled}`);
      if (!input.signer) reasons.push("TTL signer is unavailable");
      else {
        try {
          await input.signer.assertReady();
        } catch {
          reasons.push("TTL signer is unavailable");
        }
      }
      if (input.signerBalance && input.minimumSignerBalanceStroops !== undefined) {
        try {
          const balance = await input.signerBalance();
          if (balance < input.minimumSignerBalanceStroops) {
            reasons.push("TTL signer balance is below its configured floor and fee reserve");
          }
        } catch {
          reasons.push("TTL signer balance could not be verified");
        }
      }
    }
    const ready = reasons.length === 0;
    return reply.code(ready ? 200 : 503).send({
      status: ready ? "ready" : "not-ready",
      mode: input.automation ? "automated" : "persistent-audit",
      productionReady: input.service.status().snapshot?.productionReady ?? false,
      reasons: [...new Set(reasons)],
    });
  });
  app.get("/metrics", async (_request, reply) => {
    input.metrics.recordRpcStatuses(input.rpcPool.statuses());
    if (input.submitRpcPool)
      input.metrics.recordRpcStatuses(input.submitRpcPool.statuses(), "submit");
    return reply
      .type(input.metrics.registry.contentType)
      .send(await input.metrics.registry.metrics());
  });
  app.get("/v1/ttl/status", async () => {
    const status = input.service.status();
    return publicJson({
      mode: input.automation ? "automated" : "persistent-audit",
      productionReady: status.snapshot?.productionReady ?? false,
      executionEnabled: input.config.runtime.executionEnabled,
      submitEnabled: input.config.runtime.submitEnabled,
      persistentCoverage: status.snapshot?.persistentCoverage ?? "incomplete",
      running: status.running,
      refreshing: status.refreshing,
      lastSuccessAt: status.lastSuccessAt,
      lastError: status.lastError,
      latestLedger: status.snapshot?.latestLedger ?? null,
      staticInventoryComplete: status.snapshot?.staticInventoryComplete ?? false,
      targetCount: status.snapshot?.targets.length ?? 0,
      blockers: status.snapshot?.blockers ?? ["no successful TTL audit is available"],
      thresholds: input.config.runtime.thresholds,
      automation: input.automation?.status() ?? null,
      spend24h: input.store
        ? input.store.getSpendSince(new Date(Date.now() - 86_400_000).toISOString())
        : null,
    });
  });
  app.get<{
    Querystring: { kind?: TtlTargetKind; state?: TtlHealthState; limit?: string; cursor?: string };
  }>("/v1/ttl/targets", async (request, reply) => {
    const limit = Number(request.query.limit ?? "100");
    const cursor = Number(request.query.cursor ?? "0");
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 200 ||
      !Number.isInteger(cursor) ||
      cursor < 0
    ) {
      return reply.code(400).send({
        error: "limit must be 1-200 and cursor must be a non-negative integer",
      });
    }
    const snapshot = input.service.status().snapshot;
    const filtered = (snapshot?.targets ?? []).filter(
      (target) =>
        (!request.query.kind || target.kind === request.query.kind) &&
        (!request.query.state || target.state === request.query.state),
    );
    const targets = filtered.slice(cursor, cursor + limit);
    return publicJson({
      observedAt: snapshot?.observedAt ?? null,
      totalCount: filtered.length,
      count: targets.length,
      nextCursor:
        cursor + targets.length < filtered.length ? String(cursor + targets.length) : null,
      targets,
    });
  });
  app.get("/v1/ttl/plan", async () => {
    const snapshot = input.service.status().snapshot;
    if (!snapshot) {
      return {
        generatedAt: new Date().toISOString(),
        mode: "read-only",
        executionAvailable: false,
        candidateCount: 0,
        blockers: ["no successful TTL audit is available"],
        batches: [],
      };
    }
    const planner = new TtlRenewalPlanner(
      input.config.runtime.thresholds.renewalLedgers,
      input.config.runtime.targetLedgers,
      input.config.runtime.maxKeysPerTransaction,
      input.config.runtime.maxFootprintBytes,
    );
    try {
      const plan = planner.plan(snapshot);
      return publicJson({
        ...plan,
        mode: "read-only",
        executionAvailable: true,
        persistentCoverage: snapshot.persistentCoverage,
      });
    } catch (error) {
      return publicJson({
        generatedAt: new Date().toISOString(),
        observedAt: snapshot.observedAt,
        latestLedger: snapshot.latestLedger,
        mode: "read-only",
        executionAvailable: false,
        candidateCount: 0,
        blockers: [error instanceof Error ? error.message : String(error)],
        batches: [],
        persistentCoverage: snapshot.persistentCoverage,
      });
    }
  });
  if (input.store && input.config.runtime.signerPublicKey) {
    app.get<{ Querystring: { limit?: string } }>("/v1/ttl/attempts", async (request, reply) => {
      const limit = Number(request.query.limit ?? "20");
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return reply.code(400).send({ error: "limit must be an integer between 1 and 100" });
      }
      return publicJson(
        input.store
          ?.listRecentAttempts(
            ttlNetworkFingerprint(input.config),
            input.config.runtime.signerPublicKey ?? "",
            limit,
          )
          .map(publicAttempt) ?? [],
      );
    });
  }
  if (input.automation) {
    const automation = input.automation;
    const operatorToken = input.config.runtime.operatorToken;
    if (!operatorToken) throw new Error("TTL automation API requires an operator token");
    const authorize = (authorization: string | undefined): boolean =>
      validBearerToken(authorization, operatorToken);

    app.get("/v1/ttl/automation", async () => publicJson(automation.status()));
    app.post("/v1/ttl/control/pause", async (request, reply) => {
      if (!authorize(request.headers.authorization)) {
        return reply.code(401).send({ error: "unauthorized" });
      }
      return publicJson({ control: automation.pause(), status: automation.status() });
    });
    app.post("/v1/ttl/control/resume", async (request, reply) => {
      if (!authorize(request.headers.authorization)) {
        return reply.code(401).send({ error: "unauthorized" });
      }
      try {
        return publicJson({ control: await automation.resume(), status: automation.status() });
      } catch (error) {
        return reply
          .code(409)
          .send({ error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  return app;
}
