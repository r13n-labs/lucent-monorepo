import type { FastifyBaseLogger } from "fastify";

import type { AlertManager } from "../../shared/observability/alert-manager.js";
import type { LiquidationAttempt } from "../domain/liquidation-attempt.js";
import type { BotMetrics } from "../observability/metrics.js";
import type { TransactionResolution } from "../ports/liquidation-executor.js";
import type { SignerLease, StateStore } from "../ports/state-store.js";

export function releaseLiquidationLease(store: StateStore, lease: SignerLease): void {
  const cleared = lease.owningAttemptId === null ? lease : store.bindSignerLease(lease, null);
  store.releaseSignerLease(cleared);
}

export function finalizeLiquidationAttempt(
  attempt: LiquidationAttempt,
  resolution: TransactionResolution,
  context: {
    store: StateStore;
    metrics: BotMetrics;
    logger: FastifyBaseLogger;
    alerts?: AlertManager;
    finishLease: () => void;
  },
): void {
  if (resolution.status === "confirmed") {
    context.store.transitionLiquidationAttempt(attempt.id, "Confirmed", {
      errorClassification: null,
      errorMessage: null,
    });
    context.metrics.recordLiquidationAttempt(
      "confirmed",
      resolution.totals?.trovesLiquidated ?? attempt.troveIds.length,
    );
    recordConfirmationDuration(context.metrics, attempt);
    context.metrics.recordUnresolved(context.store.listActiveLiquidationAttempts().length > 0);
    logTerminal(context, attempt, "confirmed");
    context.finishLease();
    return;
  }
  if (resolution.status === "failed") {
    context.store.transitionLiquidationAttempt(attempt.id, "Failed", {
      errorClassification: "failed_on_chain",
      errorMessage: resolution.error,
    });
    context.metrics.recordLiquidationAttempt("failed", attempt.troveIds.length);
    recordConfirmationDuration(context.metrics, attempt);
    context.metrics.recordUnresolved(context.store.listActiveLiquidationAttempts().length > 0);
    logTerminal(context, attempt, "failed");
    context.finishLease();
    return;
  }
  if (resolution.status === "expired-unobserved") {
    context.store.transitionLiquidationAttempt(attempt.id, "ExpiredUnobserved", {
      errorClassification: "expired_unobserved",
      errorMessage: "transaction expired and source sequence proves it was not accepted",
    });
    context.metrics.recordLiquidationAttempt("expired_unobserved", attempt.troveIds.length);
    context.metrics.recordUnresolved(context.store.listActiveLiquidationAttempts().length > 0);
    logTerminal(context, attempt, "expired_unobserved");
    context.finishLease();
    return;
  }
  if (resolution.status === "ambiguous") {
    context.store.transitionLiquidationAttempt(attempt.id, "Ambiguous", {
      errorClassification: "ambiguous",
      errorMessage: resolution.reason,
    });
    context.metrics.recordUnresolved(true);
  }
}

function recordConfirmationDuration(metrics: BotMetrics, attempt: LiquidationAttempt): void {
  if (!attempt.sendStartedAt) return;
  const startedAt = Date.parse(attempt.sendStartedAt);
  if (Number.isFinite(startedAt)) {
    metrics.recordLiquidationConfirmation(Math.max(0, Date.now() - startedAt) / 1_000);
  }
}

function logTerminal(
  context: { logger: FastifyBaseLogger; alerts?: AlertManager },
  attempt: LiquidationAttempt,
  result: string,
): void {
  context.logger.info(
    {
      branch: attempt.branchId,
      component: "liquidation-worker",
      attemptId: attempt.id,
      troveCount: attempt.troveIds.length,
      result,
    },
    "liquidation attempt reached a terminal state",
  );
  void context.alerts?.notify({
    severity: result === "confirmed" ? "info" : "error",
    eventClass: "liquidation_terminal",
    branchId: attempt.branchId,
    incidentKey: attempt.id,
    message: `liquidation attempt ${result}`,
    fields: { attemptId: attempt.id, troveCount: attempt.troveIds.length, result },
  });
}

export function recordLiquidationTerminal(
  context: { metrics: BotMetrics; logger: FastifyBaseLogger; alerts?: AlertManager },
  attempt: LiquidationAttempt,
  result: string,
): void {
  recordConfirmationDuration(context.metrics, attempt);
  logTerminal(context, attempt, result);
}
