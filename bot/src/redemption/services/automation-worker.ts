import { createHash } from "node:crypto";

import type { AlertManager } from "../../shared/observability/alert-manager.js";
import {
  approvalExpired,
  ScopedAutomationControl,
} from "../../shared/services/automation-control.js";
import type { RedemptionAppConfig } from "../config/schema.js";
import type { RedemptionAttempt } from "../domain/attempt.js";
import {
  type RedemptionPolicyConfig,
  type RedemptionPolicyDecision,
  evaluateRedemptionPolicy,
} from "../domain/policy.js";
import type { RedemptionMetrics } from "../observability/metrics.js";
import type { RedemptionControl, RedemptionSqliteStore } from "../storage/sqlite-store.js";
import {
  type RedemptionExecutionOutcome,
  type RedemptionExecutionService,
  RedemptionPolicyRejectedError,
} from "./execution-service.js";

export type RedemptionExecutionRunner = Pick<
  RedemptionExecutionService,
  "networkFingerprint" | "sourceAccount" | "recoverActive" | "run"
>;

type AutomationLogger = {
  info(data: unknown, message: string): void;
  warn(data: unknown, message: string): void;
  error(data: unknown, message: string): void;
};

export type RedemptionAutomationStatus = {
  enabled: true;
  running: boolean;
  busy: boolean;
  paused: boolean;
  approvalRequired: boolean;
  approvalPending: boolean;
  approvalExpiresAt: string | null;
  policyReady: boolean;
  policyBlockers: string[];
  latestDecision: RedemptionPolicyDecision | null;
  latestAttemptId: string | null;
  latestAttemptState: RedemptionAttempt["state"] | null;
  nextEvaluationAt: string | null;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
};

function policyConfig(config: RedemptionAppConfig): RedemptionPolicyConfig {
  return {
    maximumFee: config.runtime.maximumFee,
    maximumSnapshotAgeMs: config.runtime.maxSnapshotAgeMs,
    inventoryCostBps: config.runtime.inventoryCostBps,
    minimumProfitBaseUnits: config.runtime.minimumProfitBaseUnits,
    minimumCollateralOutputBaseUnits: config.runtime.minimumCollateralOutputBaseUnits,
    minimumStarUsdReserveBaseUnits: config.runtime.minimumStarUsdReserveBaseUnits,
    cooldownMs: config.runtime.cooldownMs,
    nativeCollateralSac: config.deployment.nativeXlmSac,
  };
}

export class RedemptionAutomationWorker {
  readonly #approvalScope: string;
  readonly #control: ScopedAutomationControl<RedemptionControl>;
  #running = false;
  #timer: NodeJS.Timeout | null = null;
  #tickPromise: Promise<void> | null = null;
  #latestDecision: RedemptionPolicyDecision | null = null;
  #latestAttempt: RedemptionAttempt | null = null;
  #lastRunAt: string | null = null;
  #lastSuccessAt: string | null = null;
  #lastError: string | null = null;
  #policyRetryAfterMs = 0;

  constructor(
    private readonly config: RedemptionAppConfig,
    private readonly execution: RedemptionExecutionRunner,
    private readonly store: RedemptionSqliteStore,
    private readonly metrics: RedemptionMetrics,
    private readonly logger: AutomationLogger,
    private alerts?: AlertManager,
    private readonly clock: () => number = Date.now,
  ) {
    this.#approvalScope = createHash("sha256")
      .update(
        [
          execution.networkFingerprint,
          execution.sourceAccount,
          config.runtime.operatorToken ?? "no-operator-token",
          config.runtime.amount,
          config.runtime.maximumFee,
          config.runtime.maximumTransactionFeeStroops,
          config.runtime.transactionTimeoutSeconds,
          config.runtime.authLedgerTtl,
          config.runtime.minimumSignerBalanceStroops,
          config.runtime.minimumInclusionFeeStroops,
          config.runtime.inclusionFeePercentile ?? "off",
          config.runtime.inclusionFeeMultiplierBps,
          config.runtime.inclusionFeeFlatStroops,
          config.runtime.maxSnapshotAgeMs,
          config.runtime.inventoryCostBps,
          config.runtime.minimumProfitBaseUnits,
          config.runtime.minimumCollateralOutputBaseUnits,
          config.runtime.minimumStarUsdReserveBaseUnits,
          config.runtime.cooldownMs,
          config.deployment.nativeXlmSac,
        ].join(":"),
      )
      .digest("hex");
    this.#control = new ScopedAutomationControl(
      this.store,
      this.#approvalScope,
      (paused, pending) => this.metrics.recordAutomationControl(paused, pending),
    );
  }

  setAlertManager(alerts: AlertManager): void {
    this.alerts = alerts;
  }

  status(): RedemptionAutomationStatus {
    const control = this.store.getControl(this.#approvalScope);
    const nowMs = this.clock();
    const expired = approvalExpired(control, nowMs);
    const retryActive = nowMs < this.#policyRetryAfterMs;
    const latestPersisted = this.store.listRecent(
      this.execution.networkFingerprint,
      this.execution.sourceAccount,
      1,
    )[0];
    const latestConfirmed = this.store.latestConfirmed(
      this.execution.networkFingerprint,
      this.execution.sourceAccount,
    );
    const blockers: string[] = [];
    if (control.paused) blockers.push("redemption automation is paused");
    if (this.config.runtime.requireApproval && (!control.approvalPending || expired)) {
      blockers.push(expired ? "one-shot approval expired" : "one-shot approval is required");
    }
    if (this.#latestDecision?.blockers.length) {
      blockers.push(...this.#latestDecision.blockers);
    } else if (retryActive) {
      blockers.push("redemption automation retry backoff is active");
    }
    let cooldownEligibleAtMs = 0;
    if (latestConfirmed) {
      const completedAtMs = Date.parse(latestConfirmed.completedAt ?? "");
      if (!Number.isFinite(completedAtMs)) {
        blockers.push("latest confirmed redemption has an invalid completion time");
      } else {
        cooldownEligibleAtMs = completedAtMs + this.config.runtime.cooldownMs;
        if (nowMs < cooldownEligibleAtMs) blockers.push("redemption cooldown is active");
      }
    }
    const uniqueBlockers = [...new Set(blockers)];
    return {
      enabled: true,
      running: this.#running,
      busy: this.#tickPromise !== null,
      paused: control.paused,
      approvalRequired: this.config.runtime.requireApproval,
      approvalPending: control.approvalPending && !expired,
      approvalExpiresAt: control.approvalPending ? control.approvalExpiresAt : null,
      policyReady:
        !retryActive &&
        this.#lastError === null &&
        uniqueBlockers.length === 0 &&
        this.#latestDecision?.ready === true,
      policyBlockers: uniqueBlockers,
      latestDecision: this.#latestDecision,
      latestAttemptId: this.#latestAttempt?.id ?? latestPersisted?.id ?? null,
      latestAttemptState: this.#latestAttempt?.state ?? latestPersisted?.state ?? null,
      nextEvaluationAt:
        Math.max(this.#policyRetryAfterMs, cooldownEligibleAtMs) > nowMs
          ? new Date(Math.max(this.#policyRetryAfterMs, cooldownEligibleAtMs)).toISOString()
          : null,
      lastRunAt: this.#lastRunAt,
      lastSuccessAt: this.#lastSuccessAt,
      lastError: this.#lastError,
    };
  }

  listHistory(limit = 20): RedemptionAttempt[] {
    return this.store.listRecent(
      this.execution.networkFingerprint,
      this.execution.sourceAccount,
      limit,
    );
  }

  pause(): RedemptionControl {
    const control = this.#control.setPaused(true);
    this.logger.warn({}, "redemption automation paused and pending approval revoked");
    return control;
  }

  resume(): RedemptionControl {
    this.#policyRetryAfterMs = 0;
    const control = this.#control.setPaused(false);
    this.logger.info({}, "redemption automation resumed");
    this.wake();
    return control;
  }

  approveOnce(): RedemptionControl {
    if (!this.config.runtime.requireApproval) {
      throw new Error("one-shot approval is disabled by configuration");
    }
    const active = this.store.listActive(
      this.execution.networkFingerprint,
      this.execution.sourceAccount,
    );
    if (active.length > 0) {
      throw new Error(`active redemption attempt ${active[0]?.id} is already being recovered`);
    }
    const latestConfirmed = this.store.latestConfirmed(
      this.execution.networkFingerprint,
      this.execution.sourceAccount,
    );
    if (latestConfirmed?.completedAt) {
      const eligibleAtMs = Date.parse(latestConfirmed.completedAt) + this.config.runtime.cooldownMs;
      if (!Number.isFinite(eligibleAtMs)) {
        throw new Error(`confirmed attempt ${latestConfirmed.id} has an invalid completion time`);
      }
      if (this.clock() < eligibleAtMs) {
        throw new Error(
          `redemption cooldown remains active until ${new Date(eligibleAtMs).toISOString()}`,
        );
      }
    }
    const control = this.#control.grant(this.config.runtime.approvalTtlMs);
    this.#policyRetryAfterMs = 0;
    this.logger.info(
      { approvalExpiresAt: control.approvalExpiresAt },
      "one-shot redemption approval granted",
    );
    this.wake();
    return control;
  }

  wake(): void {
    if (!this.#running) return;
    void this.tick();
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    this.metrics.recordAutomationEnabled(true);
    await this.tick();
    this.#timer = setInterval(() => void this.tick(), this.config.runtime.pollIntervalMs);
    this.logger.info(
      {
        pollIntervalMs: this.config.runtime.pollIntervalMs,
        approvalRequired: this.config.runtime.requireApproval,
      },
      "redemption automation worker started",
    );
  }

  async stop(): Promise<void> {
    this.#running = false;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#tickPromise;
    this.metrics.recordAutomationEnabled(false);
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
    const nowMs = this.clock();
    this.#lastRunAt = new Date(nowMs).toISOString();
    try {
      const recovered = await this.execution.recoverActive();
      if (recovered) {
        this.#recordAttempt(recovered, "recovery");
        return;
      }

      let control = this.store.getControl(this.#approvalScope);
      if (approvalExpired(control, nowMs)) {
        control = this.store.revokeOneShotApproval();
      }
      this.metrics.recordAutomationControl(control.paused, control.approvalPending);
      if (control.paused) return;
      if (this.config.runtime.requireApproval && !control.approvalPending) return;
      if (nowMs < this.#policyRetryAfterMs) return;

      // A fresh evaluation replaces the previous transient failure. Policy
      // blockers and retry timing still gate readiness independently.
      this.#lastError = null;

      const latestConfirmed = this.store.latestConfirmed(
        this.execution.networkFingerprint,
        this.execution.sourceAccount,
      );
      const lastConfirmedAt = latestConfirmed?.completedAt ?? null;
      let decision: RedemptionPolicyDecision | null = null;
      const outcome = await this.execution.run({
        validateSnapshot: ({ snapshot, starUsdBalance }) => {
          decision = evaluateRedemptionPolicy(policyConfig(this.config), {
            snapshot,
            starUsdBalance,
            lastConfirmedAt,
            nowMs: this.clock(),
          });
          this.#recordDecision(decision);
          if (!decision.ready) {
            throw new RedemptionPolicyRejectedError(
              `redemption policy blocked: ${decision.blockers.join("; ")}`,
              decision.blockers,
            );
          }
        },
        validatePrepared: ({ snapshot, prepared, starUsdBalance }) => {
          decision = evaluateRedemptionPolicy(policyConfig(this.config), {
            snapshot,
            result: prepared.projectedResult,
            totalTransactionFeeStroops: prepared.totalFee,
            starUsdBalance,
            lastConfirmedAt,
            nowMs: this.clock(),
          });
          this.#recordDecision(decision);
          if (!decision.ready) {
            throw new RedemptionPolicyRejectedError(
              `redemption policy blocked after exact simulation: ${decision.blockers.join("; ")}`,
              decision.blockers,
            );
          }
        },
        authorizeSubmission: () => {
          const current = this.store.getControl(this.#approvalScope);
          if (current.paused) {
            throw new RedemptionPolicyRejectedError("redemption automation was paused", [
              "redemption automation is paused",
            ]);
          }
          if (
            this.config.runtime.requireApproval &&
            !this.store.consumeOneShotApproval(this.#approvalScope)
          ) {
            throw new RedemptionPolicyRejectedError(
              "one-shot redemption approval is missing or expired",
              ["one-shot approval is required"],
            );
          }
        },
      });
      this.#policyRetryAfterMs = 0;
      this.#recordOutcome(outcome);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const latestAttempt = this.store.listRecent(
        this.execution.networkFingerprint,
        this.execution.sourceAccount,
        1,
      )[0];
      if (latestAttempt && latestAttempt.createdAt >= this.#lastRunAt) {
        this.#latestAttempt = latestAttempt;
      }
      this.#lastError = error instanceof RedemptionPolicyRejectedError ? null : message;
      this.#policyRetryAfterMs = this.clock() + this.config.runtime.policyRetryMs;
      this.metrics.recordAutomationFailure();
      if (error instanceof RedemptionPolicyRejectedError) {
        await this.alerts?.notify({
          severity: "warn",
          eventClass: "redemption-policy",
          branchId: null,
          incidentKey: error.blockers.join("|"),
          message: "Automated redemption was blocked by policy",
          fields: { blockers: error.blockers.join("; ") },
        });
        return;
      }
      this.logger.error({ error: message }, "redemption automation tick failed");
      await this.alerts?.incident({
        severity: "error",
        eventClass: "redemption-automation",
        branchId: null,
        incidentKey: "worker-failure",
        message: "Redemption automation failed",
        fields: { error: message },
      });
    }
  }

  #recordDecision(decision: RedemptionPolicyDecision): void {
    this.#latestDecision = decision;
    this.metrics.recordAutomationDecision(decision);
  }

  #recordOutcome(outcome: RedemptionExecutionOutcome): void {
    this.#recordAttempt(outcome.attempt, outcome.mode);
  }

  #recordAttempt(attempt: RedemptionAttempt, mode: RedemptionExecutionOutcome["mode"]): void {
    this.#latestAttempt = attempt;
    this.metrics.recordAutomationAttempt(attempt.state);
    if (attempt.state === "Confirmed" && attempt.result && attempt.result.redeemedDebt > 0n) {
      this.#lastSuccessAt = new Date(this.clock()).toISOString();
      this.#lastError = null;
      void this.alerts?.recover({
        severity: "info",
        eventClass: "redemption-automation",
        branchId: null,
        incidentKey: "worker-failure",
        message: "Redemption automation recovered",
      });
      void this.alerts?.notify({
        severity: "info",
        eventClass: "redemption-execution",
        branchId: null,
        incidentKey: attempt.id,
        message: "Redemption confirmed",
        fields: {
          attemptId: attempt.id,
          mode,
          transactionHash: attempt.transactionHash,
          redeemedDebt: attempt.result.redeemedDebt.toString(),
          collateralSent: attempt.result.collateralSent.toString(),
        },
      });
      return;
    }
    if (attempt.state !== "Abandoned") {
      this.#lastError = `redemption attempt ended in ${attempt.state}`;
      this.#policyRetryAfterMs = this.clock() + this.config.runtime.policyRetryMs;
      void this.alerts?.incident({
        severity: "error",
        eventClass: "redemption-execution",
        branchId: null,
        incidentKey: attempt.id,
        message: "Redemption did not confirm",
        fields: {
          attemptId: attempt.id,
          mode,
          state: attempt.state,
          transactionHash: attempt.transactionHash,
        },
      });
    }
  }
}
