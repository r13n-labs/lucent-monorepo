import { createHash } from "node:crypto";

import type { AlertManager } from "../../shared/observability/alert-manager.js";
import type { TtlAppConfig } from "../config/types.js";
import type { TtlRenewalAttempt } from "../domain/renewal-attempt.js";
import { type TtlRenewalBatch, TtlRenewalPlanner } from "../domain/renewal-plan.js";
import type { TtlMetrics } from "../observability/metrics.js";
import { TtlRenewalPreparationError } from "../ports/renewal-executor.js";
import type { TtlControl, TtlSqliteStore } from "../storage/sqlite-store.js";
import type { TtlAuditService } from "./audit-service.js";
import {
  type TtlRenewalExecutionOutcome,
  type TtlRenewalExecutionService,
  TtlRenewalPolicyRejectedError,
} from "./renewal-execution-service.js";

type AutomationLogger = {
  info(data: unknown, message: string): void;
  warn(data: unknown, message: string): void;
  error(data: unknown, message: string): void;
};

export type TtlAutomationStatus = {
  enabled: true;
  running: boolean;
  busy: boolean;
  paused: boolean;
  policyReady: boolean;
  policyBlockers: string[];
  candidateCount: number;
  latestAttemptId: string | null;
  latestAttemptState: TtlRenewalAttempt["state"] | null;
  nextEvaluationAt: string | null;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  spend24hStroops: bigint;
  dailySoftBudgetStroops: bigint;
  emergencyBudgetStroops: bigint;
};

export function ttlAutomationPolicyFingerprint(
  config: TtlAppConfig,
  execution: Pick<TtlRenewalExecutionService, "networkFingerprint" | "sourceAccount">,
): string {
  const policy = {
    version: 2,
    networkFingerprint: execution.networkFingerprint,
    sourceAccount: execution.sourceAccount,
    environment: config.runtime.environment,
    manifestFingerprint: config.deployment.manifestFingerprint,
    sourceCommit: config.deployment.sourceCommit,
    rpcUrls: config.deployment.rpcUrls,
    submitRpcUrl: config.deployment.submitRpcUrl,
    inventorySeedSha256: config.runtime.inventorySeedSha256,
    auditIntervalMs: config.runtime.auditIntervalMs,
    maxInventoryProofAgeLedgers: config.runtime.maxInventoryProofAgeLedgers.toString(),
    eventPageSize: config.runtime.eventPageSize,
    eventReplayMaxPages: config.runtime.eventReplayMaxPages,
    maxPersistentTroveIds: config.runtime.maxPersistentTroveIds,
    rpcBatchSize: config.runtime.rpcBatchSize,
    rpcTimeoutMs: config.runtime.rpcTimeoutMs,
    rpcFailureThreshold: config.runtime.rpcFailureThreshold,
    rpcCooldownMs: config.runtime.rpcCooldownMs,
    maxSnapshotAgeMs: config.runtime.maxSnapshotAgeMs,
    executionEnabled: config.runtime.executionEnabled,
    submitEnabled: config.runtime.submitEnabled,
    allowTestnetExecution: config.runtime.allowTestnetExecution,
    automationEnabled: config.runtime.automationEnabled,
    automationIntervalMs: config.runtime.automationIntervalMs,
    policyRetryMs: config.runtime.policyRetryMs,
    targetLedgers: config.runtime.targetLedgers,
    warningLedgers: config.runtime.thresholds.warningLedgers.toString(),
    renewalLedgers: config.runtime.thresholds.renewalLedgers.toString(),
    criticalLedgers: config.runtime.thresholds.criticalLedgers.toString(),
    emergencyLedgers: config.runtime.emergencyLedgers.toString(),
    maxKeysPerTransaction: config.runtime.maxKeysPerTransaction,
    maxFootprintBytes: config.runtime.maxFootprintBytes,
    transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
    confirmationPollMs: config.runtime.confirmationPollMs,
    postconditionToleranceLedgers: config.runtime.postconditionToleranceLedgers.toString(),
    minimumInclusionFeeStroops: config.runtime.minimumInclusionFeeStroops.toString(),
    inclusionFeePercentile: config.runtime.inclusionFeePercentile,
    inclusionFeeMultiplierBps: config.runtime.inclusionFeeMultiplierBps.toString(),
    inclusionFeeFlatStroops: config.runtime.inclusionFeeFlatStroops.toString(),
    maximumTransactionFeeStroops: config.runtime.maximumTransactionFeeStroops.toString(),
    minimumSignerBalanceStroops: config.runtime.minimumSignerBalanceStroops.toString(),
    dailySoftBudgetStroops: config.runtime.dailySoftBudgetStroops.toString(),
    emergencyBudgetStroops: config.runtime.emergencyBudgetStroops.toString(),
    signerBackend: config.runtime.signerBackend,
    signerPublicKey: config.runtime.signerPublicKey,
    signerSocketPath: config.runtime.signerSocketPath,
    signerTimeoutMs: config.runtime.signerTimeoutMs,
    submitRpcTimeoutMs: config.runtime.submitRpcTimeoutMs,
    resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
  };
  return createHash("sha256").update(JSON.stringify(policy)).digest("hex");
}

export class TtlAutomationWorker {
  readonly #policyFingerprint: string;
  readonly #planner: TtlRenewalPlanner;
  #running = false;
  #timer: NodeJS.Timeout | null = null;
  #tickPromise: Promise<void> | null = null;
  #latestAttempt: TtlRenewalAttempt | null = null;
  #candidateCount = 0;
  #lastRunAt: string | null = null;
  #lastSuccessAt: string | null = null;
  #lastError: string | null = null;
  #retryAfterMs = 0;
  #resumeReadinessCheck: () => Promise<string[]> = async () => [];

  constructor(
    private readonly config: TtlAppConfig,
    private readonly auditService: TtlAuditService,
    private readonly execution: Pick<
      TtlRenewalExecutionService,
      "networkFingerprint" | "sourceAccount" | "recoverActive" | "run"
    >,
    private readonly store: TtlSqliteStore,
    private readonly metrics: TtlMetrics,
    private readonly logger: AutomationLogger,
    private alerts?: AlertManager,
    private readonly clock: () => number = Date.now,
  ) {
    this.#policyFingerprint = ttlAutomationPolicyFingerprint(config, execution);
    this.store.bindControlPolicy(this.#policyFingerprint);
    this.#planner = new TtlRenewalPlanner(
      config.runtime.thresholds.renewalLedgers,
      config.runtime.targetLedgers,
      config.runtime.maxKeysPerTransaction,
      config.runtime.maxFootprintBytes,
    );
  }

  setAlertManager(alerts: AlertManager): void {
    this.alerts = alerts;
  }

  setResumeReadinessCheck(check: () => Promise<string[]>): void {
    this.#resumeReadinessCheck = check;
  }

  status(): TtlAutomationStatus {
    const now = this.clock();
    const control = this.store.getControl();
    const audit = this.auditService.status();
    const active = this.store.listActiveAttempts(
      this.execution.networkFingerprint,
      this.execution.sourceAccount,
    );
    const latestPersisted = this.store.listRecentAttempts(
      this.execution.networkFingerprint,
      this.execution.sourceAccount,
      1,
    )[0];
    const spend = this.store.getSpendSince(new Date(now - 86_400_000).toISOString());
    const blockers: string[] = [];
    if (control.paused) blockers.push("TTL automation is paused");
    if (!audit.snapshot) blockers.push("no successful TTL audit is available");
    else {
      if (!audit.snapshot.productionReady) blockers.push(...audit.snapshot.blockers);
      if (now - Date.parse(audit.snapshot.observedAt) > this.config.runtime.maxSnapshotAgeMs) {
        blockers.push("TTL audit snapshot is stale");
      }
    }
    if (audit.lastError) blockers.push("latest TTL audit failed");
    if (active.length > 0) blockers.push("a TTL renewal attempt requires recovery");
    if (spend.feeStroops >= this.config.runtime.emergencyBudgetStroops) {
      blockers.push("TTL emergency rolling budget is exhausted");
    }
    if (now < this.#retryAfterMs) blockers.push("TTL automation retry backoff is active");
    return {
      enabled: true,
      running: this.#running,
      busy: this.#tickPromise !== null,
      paused: control.paused,
      policyReady: blockers.length === 0 && this.#lastError === null,
      policyBlockers: [...new Set(blockers)],
      candidateCount: this.#candidateCount,
      latestAttemptId: this.#latestAttempt?.id ?? latestPersisted?.id ?? null,
      latestAttemptState: this.#latestAttempt?.state ?? latestPersisted?.state ?? null,
      nextEvaluationAt:
        this.#retryAfterMs > now ? new Date(this.#retryAfterMs).toISOString() : null,
      lastRunAt: this.#lastRunAt,
      lastSuccessAt: this.#lastSuccessAt,
      lastError: this.#lastError,
      spend24hStroops: spend.feeStroops,
      dailySoftBudgetStroops: this.config.runtime.dailySoftBudgetStroops,
      emergencyBudgetStroops: this.config.runtime.emergencyBudgetStroops,
    };
  }

  listHistory(limit = 20): TtlRenewalAttempt[] {
    return this.store.listRecentAttempts(
      this.execution.networkFingerprint,
      this.execution.sourceAccount,
      limit,
    );
  }

  pause(): TtlControl {
    const control = this.store.setPaused(true, this.#policyFingerprint);
    this.metrics.recordAutomationControl(true);
    this.logger.warn({}, "TTL automation paused");
    return control;
  }

  async resume(): Promise<TtlControl> {
    const audit = this.auditService.status();
    if (!audit.snapshot?.productionReady || audit.lastError) {
      throw new Error(
        "TTL automation cannot resume until a complete successful audit is available",
      );
    }
    if (
      this.clock() - Date.parse(audit.snapshot.observedAt) >
      this.config.runtime.maxSnapshotAgeMs
    ) {
      throw new Error("TTL automation cannot resume with a stale audit snapshot");
    }
    const spend = this.store.getSpendSince(new Date(this.clock() - 86_400_000).toISOString());
    if (spend.feeStroops >= this.config.runtime.emergencyBudgetStroops) {
      throw new Error("TTL automation cannot resume while the emergency budget is exhausted");
    }
    const dependencyBlockers = await this.#resumeReadinessCheck();
    if (dependencyBlockers.length > 0) {
      throw new Error(`TTL automation cannot resume: ${dependencyBlockers.join("; ")}`);
    }
    if (
      this.store.listActiveAttempts(this.execution.networkFingerprint, this.execution.sourceAccount)
        .length > 0
    ) {
      throw new Error("TTL automation cannot resume while an attempt requires recovery");
    }
    this.#retryAfterMs = 0;
    this.#lastError = null;
    const control = this.store.setPaused(false, this.#policyFingerprint);
    this.metrics.recordAutomationControl(false);
    this.logger.info({}, "TTL automation resumed");
    this.wake();
    return control;
  }

  wake(): void {
    if (this.#running) void this.tick();
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    this.metrics.recordAutomationRunning(true);
    this.metrics.recordAutomationControl(this.store.getControl().paused);
    await this.tick();
    this.#timer = setInterval(() => void this.tick(), this.config.runtime.automationIntervalMs);
    this.logger.info(
      { intervalMs: this.config.runtime.automationIntervalMs },
      "TTL automation worker started",
    );
  }

  async stop(): Promise<void> {
    this.#running = false;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#tickPromise;
    this.metrics.recordAutomationRunning(false);
  }

  async tick(): Promise<void> {
    if (this.#tickPromise) return this.#tickPromise;
    this.#tickPromise = this.#runTick();
    try {
      await this.#tickPromise;
    } finally {
      this.#tickPromise = null;
    }
  }

  async #runTick(): Promise<void> {
    const now = this.clock();
    this.#lastRunAt = new Date(now).toISOString();
    try {
      const recovered = await this.execution.recoverActive();
      if (recovered) {
        this.#recordAttempt(recovered);
        return;
      }
      if (this.store.getControl().paused || now < this.#retryAfterMs) return;
      await this.auditService.refresh();
      const audit = this.auditService.status();
      if (!audit.snapshot || audit.lastError || !audit.snapshot.productionReady) {
        throw new TtlRenewalPolicyRejectedError(
          `TTL inventory is not production-ready: ${audit.snapshot?.blockers.join("; ") ?? audit.lastError ?? "no snapshot"}`,
        );
      }
      const plan = this.#planner.plan(audit.snapshot);
      this.#candidateCount = plan.candidateCount;
      this.metrics.recordRenewalCandidates(plan.candidateCount);
      const emergencyCount = audit.snapshot.targets.filter(
        (target) =>
          target.remainingLedgers !== null &&
          target.remainingLedgers <= this.config.runtime.emergencyLedgers,
      ).length;
      this.metrics.recordEmergencyTargets(emergencyCount);
      if (emergencyCount > 0) {
        await this.alerts?.incident({
          severity: "error",
          eventClass: "ttl-inventory",
          branchId: null,
          incidentKey: "emergency-ttl",
          message: "Lucent state is inside the emergency TTL margin",
          fields: { targetCount: emergencyCount },
        });
      } else {
        await this.alerts?.recover({
          severity: "info",
          eventClass: "ttl-inventory",
          branchId: null,
          incidentKey: "emergency-ttl",
          message: "Lucent state is above the emergency TTL margin",
        });
      }
      for (const [index, batch] of plan.batches.entries()) {
        if (this.store.getControl().paused) return;
        await this.#runBatch(batch, `ttl-auto:${plan.latestLedger}:${index}`);
      }
      const spend = this.store.getSpendSince(new Date(this.clock() - 86_400_000).toISOString());
      this.metrics.recordSpend(spend.feeStroops, this.config.runtime.dailySoftBudgetStroops);
      if (spend.feeStroops > this.config.runtime.dailySoftBudgetStroops) {
        await this.alerts?.incident({
          severity: "warn",
          eventClass: "ttl-budget",
          branchId: null,
          incidentKey: "daily-soft-budget",
          message: "TTL rolling spend exceeded the soft budget",
          fields: { feeStroops: spend.feeStroops.toString() },
        });
      } else {
        await this.alerts?.recover({
          severity: "info",
          eventClass: "ttl-budget",
          branchId: null,
          incidentKey: "daily-soft-budget",
          message: "TTL rolling spend returned below the soft budget",
        });
      }
      this.#retryAfterMs = 0;
      this.#lastError = null;
      this.#lastSuccessAt = new Date(this.clock()).toISOString();
      await this.alerts?.recover({
        severity: "info",
        eventClass: "ttl-automation",
        branchId: null,
        incidentKey: "worker-failure",
        message: "TTL automation recovered",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#lastError = message;
      this.#retryAfterMs = this.clock() + this.config.runtime.policyRetryMs;
      this.metrics.recordAutomationFailure();
      const policy = error instanceof TtlRenewalPolicyRejectedError;
      this.logger[policy ? "warn" : "error"]({ error: message }, "TTL automation tick failed");
      await this.alerts?.incident({
        severity: policy ? "warn" : "error",
        eventClass: "ttl-automation",
        branchId: null,
        incidentKey: "worker-failure",
        message: policy ? "TTL automation was blocked by policy" : "TTL automation failed",
        fields: { error: message },
      });
    }
  }

  async #runBatch(batch: TtlRenewalBatch, idRoot: string): Promise<void> {
    try {
      const outcome = await this.execution.run(
        batch,
        {
          authorizeSubmission: () => {
            if (this.store.getControl().paused) {
              throw new TtlRenewalPolicyRejectedError("TTL automation was paused before signing");
            }
          },
        },
        `${idRoot}:${batch.fingerprint.slice(0, 16)}`,
      );
      this.#recordOutcome(outcome);
    } catch (error) {
      if (
        error instanceof TtlRenewalPreparationError &&
        ["resource_limit_exceeded", "fee_cap_exceeded"].includes(error.classification) &&
        batch.targets.length > 1
      ) {
        const [left, right] = this.#planner.split(batch);
        await this.#runBatch(left, `${idRoot}:a`);
        await this.#runBatch(right, `${idRoot}:b`);
        return;
      }
      throw error;
    }
  }

  #recordOutcome(outcome: TtlRenewalExecutionOutcome): void {
    this.#recordAttempt(outcome.attempt);
  }

  #recordAttempt(attempt: TtlRenewalAttempt): void {
    this.#latestAttempt = attempt;
    this.metrics.recordAutomationAttempt(attempt.state);
    if (attempt.actualFeeStroops !== null) {
      this.metrics.recordConfirmedFee(attempt.actualFeeStroops, attempt.targetIds.length);
    }
    if (attempt.state !== "Confirmed" && attempt.state !== "ExpiredUnobserved") {
      throw new Error(`TTL renewal attempt ${attempt.id} ended in ${attempt.state}`);
    }
  }
}
