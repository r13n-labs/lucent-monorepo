import Fastify, { type FastifyInstance } from "fastify";

import { createTroveSnapshot } from "../../shared/domain/precision.js";
import type { TroveSnapshot } from "../../shared/domain/trove.js";
import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import { throttleReadinessReason } from "../../shared/stellar/rpc-throttle.js";
import type { AppConfig, NormalizedBranch } from "../config/types.js";
import { nearLiquidationTroves, orderLiquidationCandidates } from "../domain/candidate-engine.js";
import type { LucentReader } from "../ports/lucent-reader.js";
import type { StateStore, StoredBranchState } from "../ports/state-store.js";
import type { LedgerProgress } from "../services/ledger-progress.js";
import {
  idleExecutionStatus,
  type ExecutionStatusProvider,
} from "../services/liquidation-worker.js";
import type { BotMetrics } from "./metrics.js";

function publicTrove(trove: TroveSnapshot) {
  return {
    branch: trove.branchId,
    id: trove.id,
    status: trove.status,
    entireCollateral: trove.entireCollateral.toString(),
    entireDebt: trove.entireDebt.toString(),
    annualInterestRate: trove.annualInterestRate.toString(),
    collateralRatio: trove.collateralRatio?.toString() ?? null,
    liquidationPrice: trove.liquidationPrice?.toString() ?? null,
    liquidatable: trove.liquidatable,
    nearLiquidation: trove.nearLiquidation,
    sourceLedger: trove.sourceLedger.toString(),
    observedAt: trove.observedAt,
  };
}

function publicBranch(state: StoredBranchState) {
  return {
    branch: state.branchId,
    ready: state.ready,
    latestLedger: state.latestLedger?.toString() ?? null,
    effectivePrice: state.effectivePrice?.toString() ?? null,
    minimumCollateralRatio: state.minimumCollateralRatio?.toString() ?? null,
    activeCount: state.activeCount?.toString() ?? null,
    lastZombieTrove: state.lastZombieTrove,
    stabilityPoolDeposits: state.stabilityPoolDeposits?.toString() ?? null,
    bootstrapping: state.bootstrapping,
    mintingDebtAllowed: state.mintingDebtAllowed,
    pauseGuardian: state.pauseGuardian,
    shutdown: state.shutdown,
    compatibility: state.compatibility,
    compatibilityBlocked: state.compatibilityBlocked,
    compatibilityBlockReason: state.compatibilityBlockReason,
    executionBlockedReason: state.executionBlockedReason,
    eventCursor: state.eventCursor,
    eventLedger: state.eventLedger?.toString() ?? null,
    lastReconciledAt: state.lastReconciledAt,
    error: state.lastError,
  };
}

function formatStroopsAsXlm(stroops: bigint): string {
  const negative = stroops < 0n;
  const absolute = negative ? -stroops : stroops;
  const whole = absolute / 10_000_000n;
  const fraction = (absolute % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

function readiness(
  states: StoredBranchState[],
  expectedBranches: number,
  maxAgeMs: number,
  maxEventLagLedgers: bigint,
): { ready: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (states.length !== expectedBranches) reasons.push("not all branches are registered");
  for (const state of states) {
    if (!state.ready) reasons.push(`${state.branchId} is not ready`);
    if (state.eventCursor === null || state.eventLedger === null) {
      reasons.push(`${state.branchId} has no event checkpoint`);
    } else if (
      state.latestLedger !== null &&
      state.latestLedger > state.eventLedger &&
      state.latestLedger - state.eventLedger > maxEventLagLedgers
    ) {
      reasons.push(`${state.branchId} event checkpoint is stale`);
    }
    if (!state.lastReconciledAt) {
      reasons.push(`${state.branchId} has not reconciled`);
    } else if (Date.now() - Date.parse(state.lastReconciledAt) > maxAgeMs) {
      reasons.push(`${state.branchId} reconciliation is stale`);
    }
  }
  return { ready: reasons.length === 0, reasons };
}

export function buildApi(input: {
  config: AppConfig;
  store: StateStore;
  reader: LucentReader;
  metrics: BotMetrics;
  rpcPool: RpcPool;
  /** The pinned submit endpoint's pool, shared with the executor; absent in monitor-only mode. */
  submitRpcPool?: RpcPool;
  /** When set, readiness reports a branch whose ledger progress cannot be established. */
  ledgerProgress?: LedgerProgress;
  execution?: ExecutionStatusProvider;
  logStream?: { write(message: string): void };
}): FastifyInstance {
  const app = Fastify({
    logger: {
      level: input.config.runtime.logLevel,
      ...(input.logStream ? { stream: input.logStream } : {}),
      base: {
        environment: input.config.runtime.environment,
        network: input.config.deployment.networkName,
      },
    },
  });
  const branches = new Map<string, NormalizedBranch>(
    input.config.deployment.branches.map((branch) => [branch.id, branch]),
  );

  app.get("/health/live", async () => ({ status: "live" }));

  app.get("/health/ready", async (_request, reply) => {
    const result = readiness(
      input.store.listBranchStates(),
      branches.size,
      input.config.runtime.reconcileIntervalMs * 2,
      input.config.runtime.maxEventLagLedgers,
    );
    if (!input.rpcPool.statuses().some((endpoint) => endpoint.healthy)) {
      result.ready = false;
      result.reasons.push("no healthy read RPC endpoint");
    }
    for (const branchId of branches.keys()) {
      const reason = input.ledgerProgress?.readinessReason(branchId) ?? null;
      if (reason) {
        result.ready = false;
        result.reasons.push(reason);
      }
    }
    const throttled = throttleReadinessReason(input.rpcPool.statuses());
    if (throttled) {
      result.ready = false;
      result.reasons.push(throttled);
    }
    const submitThrottled = input.submitRpcPool
      ? throttleReadinessReason(input.submitRpcPool.statuses())
      : null;
    if (submitThrottled) {
      result.ready = false;
      result.reasons.push(`submit ${submitThrottled}`);
    }
    const execution = input.execution?.status() ?? idleExecutionStatus(input.store);
    if (!execution.ready) {
      result.ready = false;
      result.reasons.push(execution.reason ?? "execution prerequisites are not ready");
    }
    return reply.code(result.ready ? 200 : 503).send({
      status: result.ready ? "ready" : "not-ready",
      reasons: result.reasons,
      // Non-blocking: the lens is an optimization, and a keeper that fell back is still correct.
      notes: input.reader.monitoringNotes?.() ?? [],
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

  app.get("/v1/branches", async () => ({
    branches: input.store.listBranchStates().map(publicBranch),
  }));

  app.get("/v1/execution", async () => {
    const status = input.execution?.status() ?? idleExecutionStatus(input.store);
    return {
      enabled: status.enabled,
      ready: status.ready,
      leaseHeld: status.leaseHeld,
      signerBalanceXlm:
        status.signerBalance === null ? null : formatStroopsAsXlm(status.signerBalance),
      unresolvedAttempts: status.unresolvedAttempts,
      reason: status.reason,
    };
  });

  app.get<{ Params: { branch: string }; Querystring: { kind?: string } }>(
    "/v1/branches/:branch/candidates",
    async (request, reply) => {
      if (!branches.has(request.params.branch)) {
        return reply.code(404).send({ error: "unknown branch" });
      }
      const troves = input.store.listTroves(request.params.branch);
      const selected =
        request.query.kind === "liquidatable"
          ? orderLiquidationCandidates(troves)
          : nearLiquidationTroves(troves);
      return { branch: request.params.branch, troves: selected.map(publicTrove) };
    },
  );

  app.get<{ Params: { branch: string } }>("/v1/branches/:branch/troves", async (request, reply) => {
    if (!branches.has(request.params.branch)) {
      return reply.code(404).send({ error: "unknown branch" });
    }
    return {
      branch: request.params.branch,
      troves: input.store.listTroves(request.params.branch).map(publicTrove),
    };
  });

  app.get<{ Params: { branch: string; id: string } }>(
    "/v1/branches/:branch/troves/:id",
    async (request, reply) => {
      const branch = branches.get(request.params.branch);
      const troveId = Number(request.params.id);
      if (!branch) return reply.code(404).send({ error: "unknown branch" });
      if (!Number.isInteger(troveId) || troveId < 0 || troveId > 0xffff_ffff) {
        return reply.code(400).send({ error: "trove ID must be a u32" });
      }
      try {
        const [trove, policy] = await Promise.all([
          input.reader.readLatestTrove(branch, troveId),
          input.reader.readBranchPolicy(branch),
        ]);
        return publicTrove(
          createTroveSnapshot({
            branchId: branch.id,
            trove,
            price: policy.effectivePrice,
            minimumCollateralRatio: policy.risk.minimumCollateralRatio,
            warningRatioBps: input.config.runtime.warningRatioBps,
            sourceLedger: policy.ledger,
          }),
        );
      } catch (error) {
        request.log.warn(
          {
            branch: branch.id,
            troveId,
            error: error instanceof Error ? error.message : String(error),
          },
          "live trove refresh failed",
        );
        return reply.code(502).send({ error: "contract read failed" });
      }
    },
  );

  return app;
}
