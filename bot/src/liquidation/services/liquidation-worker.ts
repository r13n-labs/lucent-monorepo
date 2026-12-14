import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { FastifyBaseLogger } from "fastify";

import { networkFingerprint } from "../../shared/domain/network-identity.js";
import { createTroveSnapshot } from "../../shared/domain/precision.js";
import type { TroveSnapshot } from "../../shared/domain/trove.js";
import type { AlertManager } from "../../shared/observability/alert-manager.js";
import { runWithRpcPriority } from "../../shared/stellar/rpc-limiter.js";
import { pollTransaction } from "../../shared/stellar/transaction-polling.js";
import type { AppConfig, NormalizedBranch } from "../config/types.js";
import { buildLiquidationBatch } from "../domain/batcher.js";
import type { LiquidationAttempt } from "../domain/liquidation-attempt.js";
import type { BotMetrics } from "../observability/metrics.js";
import {
  ContractCompatibilityError,
  type LiquidationExecutor,
  LiquidationPreparationError,
  type SubmissionResult,
  type TransactionResolution,
} from "../ports/liquidation-executor.js";
import type { BranchPolicy, LucentReader } from "../ports/lucent-reader.js";
import type { SignerLease, StateStore } from "../ports/state-store.js";
import { evaluateCompatibility } from "../stellar/compatibility.js";
import {
  finalizeLiquidationAttempt,
  recordLiquidationTerminal,
  releaseLiquidationLease,
} from "./attempt-finalizer.js";
import type { Reconciler } from "./reconciler.js";

export type ExecutionStatus = {
  enabled: boolean;
  ready: boolean;
  leaseHeld: boolean;
  signerBalance: bigint | null;
  unresolvedAttempts: number;
  reason: string | null;
};

export interface ExecutionStatusProvider {
  status(): ExecutionStatus;
}

export function idleExecutionStatus(
  store: Pick<StateStore, "listActiveLiquidationAttempts">,
  enabled = false,
): ExecutionStatus {
  const unresolvedAttempts = store.listActiveLiquidationAttempts().length;
  return {
    enabled,
    ready: !enabled && unresolvedAttempts === 0,
    leaseHeld: false,
    signerBalance: null,
    unresolvedAttempts,
    reason:
      unresolvedAttempts > 0
        ? "an unresolved liquidation attempt requires recovery"
        : enabled
          ? "execution worker is initializing"
          : null,
  };
}

function protocolStateFingerprint(policy: BranchPolicy, troves: readonly TroveSnapshot[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        {
          activeCount: policy.activeCount,
          lastZombieTrove: policy.lastZombieTrove,
          stabilityPoolDeposits: policy.stabilityPoolDeposits,
          troves: troves.map((trove) => ({
            id: trove.id,
            status: trove.status,
            entireCollateral: trove.entireCollateral,
            entireDebt: trove.entireDebt,
            updatedAt: trove.updatedAt,
          })),
        },
        (_key, value) => (typeof value === "bigint" ? value.toString() : value),
      ),
    )
    .digest("hex");
}

export class LiquidationWorker implements ExecutionStatusProvider {
  readonly #instanceId = randomUUID();
  readonly #networkFingerprint: string;
  readonly #sourceAccount: string;
  #lease: SignerLease | null = null;
  #timer: NodeJS.Timeout | null = null;
  #leaseTimer: NodeJS.Timeout | null = null;
  #running = false;
  #stopped = true;
  #signerBalance: bigint | null = null;
  #reason: string | null = "execution worker has not started";
  #leaseReason: string | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly reader: LucentReader,
    private readonly executor: LiquidationExecutor,
    private readonly reconciler: Reconciler,
    private readonly store: StateStore,
    private readonly metrics: BotMetrics,
    private readonly logger: FastifyBaseLogger,
    private readonly alerts?: AlertManager,
  ) {
    if (!executor.sourceAccount) throw new Error("execution requires a liquidator source account");
    this.#sourceAccount = executor.sourceAccount;
    this.#networkFingerprint = networkFingerprint(config.deployment.networkPassphrase);
  }

  async start(): Promise<void> {
    this.#stopped = false;
    await this.#maintainLease();
    await this.#run();
    this.#timer = setInterval(() => void this.#run(), this.config.runtime.pollIntervalMs);
    const heartbeatMs = Math.max(5_000, (this.config.runtime.signerLeaseSeconds * 1_000) / 3);
    this.#leaseTimer = setInterval(() => void this.#maintainLease(), heartbeatMs);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    if (this.#leaseTimer) clearInterval(this.#leaseTimer);
    this.#timer = null;
    this.#leaseTimer = null;
    while (this.#running) await delay(25);
    if (this.#lease) {
      try {
        releaseLiquidationLease(this.store, this.#lease);
      } catch (error) {
        this.logger.warn(
          {
            component: "liquidation-worker",
            error: error instanceof Error ? error.message : String(error),
          },
          "could not release signer lease during shutdown",
        );
      }
      this.#lease = null;
    }
    this.metrics.recordSignerLease(false);
  }

  status(): ExecutionStatus {
    const unresolvedAttempts = this.store.listActiveLiquidationAttempts().length;
    const branchReason = this.config.deployment.branches
      .map((branch) => {
        const state = this.store.getBranchState(branch.id);
        if (!state) return `${branch.id} is not registered`;
        if (state.compatibilityBlocked) {
          return state.compatibilityBlockReason ?? `${branch.id} compatibility is blocked`;
        }
        if (state.executionBlockedReason) return state.executionBlockedReason;
        if (!state.ready) return `${branch.id} is not ready`;
        return null;
      })
      .find((reason) => reason !== null);
    const reason = this.#leaseReason ?? this.#reason ?? branchReason ?? null;
    return {
      enabled: true,
      ready:
        !this.#stopped &&
        this.#lease !== null &&
        reason === null &&
        unresolvedAttempts === 0 &&
        this.#signerBalance !== null &&
        this.#signerBalance >= this.config.runtime.minimumSignerBalanceStroops,
      leaseHeld: this.#lease !== null,
      signerBalance: this.#signerBalance,
      unresolvedAttempts,
      reason,
    };
  }

  async #maintainLease(): Promise<void> {
    if (this.#stopped) return;
    const now = new Date();
    const expiresAt = new Date(
      now.getTime() + this.config.runtime.signerLeaseSeconds * 1_000,
    ).toISOString();
    if (!this.#lease) {
      this.#lease = this.store.acquireSignerLease({
        networkFingerprint: this.#networkFingerprint,
        sourceAccount: this.#sourceAccount,
        instanceId: this.#instanceId,
        now: now.toISOString(),
        expiresAt,
      });
    } else {
      this.#lease = this.store.renewSignerLease(this.#lease, now.toISOString(), expiresAt);
    }
    if (!this.#lease) {
      this.#leaseReason = "signer lease is held by another instance or was lost";
      this.metrics.recordSignerLease(false);
      return;
    }
    this.metrics.recordSignerLease(true);
    this.#leaseReason = null;
  }

  async #run(): Promise<void> {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    try {
      await this.#maintainLease();
      if (!this.#lease) return;
      await this.#refreshBalance();
      if (this.#signerBalance === null) return;

      const activeAttempts = this.store.listActiveLiquidationAttempts();
      this.metrics.recordUnresolved(activeAttempts.length > 0);
      const foreignAttempt = activeAttempts.find(
        (attempt) =>
          attempt.networkFingerprint !== this.#networkFingerprint ||
          attempt.sourceAccount !== this.#sourceAccount,
      );
      if (foreignAttempt) {
        this.#reason = "an unresolved attempt belongs to another network or source account";
        return;
      }
      const active = this.store.getActiveLiquidationAttempt(
        this.#networkFingerprint,
        this.#sourceAccount,
      );
      if (active) {
        await this.#recover(active);
        return;
      }

      if (this.#signerBalance < this.config.runtime.minimumSignerBalanceStroops) {
        this.#reason = "signer balance is below the configured minimum";
        void this.alerts?.incident({
          severity: "error",
          eventClass: "signer_balance",
          branchId: null,
          incidentKey: "low",
          message: this.#reason,
        });
        return;
      }
      void this.alerts?.recover({
        severity: "info",
        eventClass: "signer_balance",
        branchId: null,
        incidentKey: "low",
        message: "signer balance recovered above the configured minimum",
      });
      this.#reason = null;
      for (const branch of this.config.deployment.branches) {
        if (await this.#tryBranch(branch)) break;
      }
    } catch (error) {
      this.#reason = error instanceof Error ? error.message : String(error);
      this.logger.error(
        { component: "liquidation-worker", error: this.#reason },
        "liquidation worker iteration failed",
      );
    } finally {
      this.#running = false;
    }
  }

  async #refreshBalance(): Promise<void> {
    try {
      this.#signerBalance = await this.executor.getSignerBalance(this.#sourceAccount);
      this.metrics.recordSignerBalance(this.#signerBalance);
    } catch (error) {
      this.#signerBalance = null;
      this.#reason = `could not load signer balance: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  async #tryBranch(branch: NormalizedBranch): Promise<boolean> {
    const state = this.store.getBranchState(branch.id);
    if (
      !state?.ready ||
      state.compatibility === "incompatible" ||
      state.executionBlockedReason !== null
    ) {
      return false;
    }
    const cached = buildLiquidationBatch(
      this.store.listTroves(branch.id),
      branch.maxLiquidationBatch,
      this.config.runtime.fastMode,
    );
    if (cached.length === 0) return false;

    // A liquidatable candidate is cached, so what follows is acting, not monitoring: the fresh
    // re-reads, the simulation and the submission queue ahead of background reads.
    return runWithRpcPriority("execution", async () => {
      const policy = await this.reader.readBranchPolicy(branch);
      const compatibility = evaluateCompatibility(branch, policy.versions);
      if (compatibility.status === "incompatible") {
        await this.#recordCompatibilityFailure(branch, compatibility.reasons.join("; "));
        return false;
      }
      try {
        await this.executor.verifyBranch(branch);
      } catch (error) {
        if (!(error instanceof ContractCompatibilityError)) throw error;
        await this.#recordCompatibilityFailure(branch, error.message);
        return false;
      }
      const latest = await Promise.all(
        cached.map((candidate) => this.reader.readLatestTrove(branch, candidate.id)),
      );
      const current = latest.map((trove) =>
        createTroveSnapshot({
          branchId: branch.id,
          trove,
          price: policy.effectivePrice,
          minimumCollateralRatio: policy.risk.minimumCollateralRatio,
          warningRatioBps: this.config.runtime.warningRatioBps,
          sourceLedger: policy.ledger,
        }),
      );
      const batch = buildLiquidationBatch(
        current,
        branch.maxLiquidationBatch,
        this.config.runtime.fastMode,
      );
      if (batch.length === 0) return false;
      const suppressionFingerprint = protocolStateFingerprint(policy, batch);
      const suppression = this.store.getLiquidationSuppression(branch.id);
      if (suppression?.fingerprint === suppressionFingerprint) return false;
      if (suppression) this.store.clearLiquidationSuppression(branch.id);
      return this.#execute(
        branch,
        batch.map((trove) => trove.id),
        suppressionFingerprint,
      );
    });
  }

  async #recordCompatibilityFailure(branch: NormalizedBranch, reason: string): Promise<void> {
    const message = `execution compatibility check failed: ${reason}`;
    this.#reason = message;
    this.store.blockBranchCompatibility(branch.id, message);
    this.metrics.recordBranchReady(branch.id, false);
    await this.alerts?.incident({
      severity: "error",
      eventClass: "contract_compatibility",
      branchId: branch.id,
      incidentKey: "execution",
      message,
    });
  }

  async #execute(
    branch: NormalizedBranch,
    troveIds: number[],
    suppressionFingerprint: string,
  ): Promise<boolean> {
    const attemptId = randomUUID();
    let attempt = this.store.createLiquidationAttempt({
      id: attemptId,
      networkFingerprint: this.#networkFingerprint,
      branchId: branch.id,
      sourceAccount: this.#sourceAccount,
      troveIds,
    });
    this.#lease = this.store.bindSignerLease(this.#requiredLease(), attempt.id);
    try {
      attempt = this.store.transitionLiquidationAttempt(attempt.id, "Simulating");
      const prepared = await this.executor.prepare(branch, troveIds);
      this.metrics.recordTransactionFees(
        prepared.inclusionFee,
        prepared.resourceFee,
        prepared.totalFee,
      );
      attempt = this.store.transitionLiquidationAttempt(attempt.id, "Simulated", {
        simulationLedger: prepared.simulationLedger,
        simulationResultJson: prepared.simulationResultJson,
        sourceSequence: prepared.sourceSequence,
        minTime: prepared.minTime,
        maxTime: prepared.maxTime,
        inclusionFee: prepared.inclusionFee,
        resourceFee: prepared.resourceFee,
        totalFee: prepared.totalFee,
      });
      const signed = await this.executor.sign(prepared);
      attempt = this.store.transitionLiquidationAttempt(attempt.id, "Signed", {
        signedEnvelopeXdr: signed.envelopeXdr,
        transactionHash: signed.transactionHash,
      });
      this.logger.info(
        {
          branch: branch.id,
          component: "liquidation-worker",
          attemptId: attempt.id,
          troveCount: troveIds.length,
          inclusionFeeStroops: prepared.inclusionFee.toString(),
          resourceFeeStroops: prepared.resourceFee.toString(),
          totalFeeStroops: prepared.totalFee.toString(),
        },
        "liquidation envelope signed and durably persisted",
      );
      await this.#sendSigned(attempt);
      return true;
    } catch (error) {
      const current = this.store.getLiquidationAttempt(attemptId);
      if (current?.state === "Simulating" || current?.state === "Simulated") {
        const classification =
          error instanceof LiquidationPreparationError
            ? error.classification
            : "pre_submission_error";
        this.store.transitionLiquidationAttempt(current.id, "SimulationRejected", {
          errorClassification: classification,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        this.metrics.recordLiquidationAttempt("simulation_rejected", troveIds.length);
        if (classification === "fee_cap_exceeded") this.metrics.recordFeeCapRejection();
        const requiresExecutionBlock =
          classification === "state_restoration_required" ||
          classification === "authorization_mismatch";
        if (requiresExecutionBlock) {
          const detail = error instanceof Error ? error.message : String(error);
          const reason = `execution blocked after ${classification}: ${detail}`;
          this.store.blockBranchExecution(branch.id, reason);
          this.metrics.recordBranchReady(branch.id, false);
          this.#reason = reason;
        }
        if (classification === "cannot_redistribute" || classification === "nothing_to_liquidate") {
          this.store.saveLiquidationSuppression({
            branchId: branch.id,
            fingerprint: suppressionFingerprint,
            reason: classification,
          });
        }
        this.logger.warn(
          {
            branch: branch.id,
            component: "liquidation-worker",
            attemptId: current.id,
            troveCount: troveIds.length,
            classification,
          },
          "liquidation preparation rejected",
        );
        const alert = {
          severity: requiresExecutionBlock
            ? ("error" as const)
            : classification === "simulation_rejected" || classification === "nothing_to_liquidate"
              ? ("info" as const)
              : ("warn" as const),
          eventClass: "liquidation_simulation",
          branchId: branch.id,
          incidentKey: classification,
          message: requiresExecutionBlock
            ? "liquidation execution blocked after unsafe simulation result"
            : "liquidation preparation rejected",
          fields: { attemptId: current.id, troveCount: troveIds.length, classification },
        };
        if (requiresExecutionBlock) void this.alerts?.incident(alert);
        else void this.alerts?.notify(alert);
        this.#clearAttemptLease();
        return false;
      }
      if (current?.state === "SendStarted" || current?.state === "Submitted") {
        this.store.transitionLiquidationAttempt(current.id, "Ambiguous", {
          errorClassification: "submission_ambiguous",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        this.metrics.recordUnresolved(true);
        this.logger.warn(
          {
            branch: branch.id,
            component: "liquidation-worker",
            attemptId: current.id,
            classification: "submission_ambiguous",
          },
          "liquidation submission became ambiguous",
        );
        void this.alerts?.incident({
          severity: "error",
          eventClass: "liquidation_ambiguous",
          branchId: branch.id,
          incidentKey: current.id,
          message: "liquidation submission became ambiguous",
          fields: { attemptId: current.id },
        });
        return true;
      }
      throw error;
    } finally {
      const current = this.store.getLiquidationAttempt(attemptId);
      if (current && ["Confirmed", "Failed", "SimulationRejected"].includes(current.state)) {
        await this.#reconcileAfterAttempt(branch);
      }
    }
  }

  async #sendSigned(attempt: LiquidationAttempt): Promise<void> {
    if (!attempt.signedEnvelopeXdr || !attempt.transactionHash) {
      throw new Error("signed attempt is missing its durable envelope or hash");
    }
    const now = new Date();
    const fenced = this.store.markLiquidationSendStarted({
      attemptId: attempt.id,
      lease: this.#requiredLease(),
      now: now.toISOString(),
      expiresAt: new Date(
        now.getTime() + this.config.runtime.signerLeaseSeconds * 1_000,
      ).toISOString(),
    });
    this.#lease = fenced.lease;
    let current = fenced.attempt;
    const submitted = await this.executor.submit(
      attempt.signedEnvelopeXdr,
      attempt.transactionHash,
    );
    if (submitted.hash && submitted.hash !== attempt.transactionHash) {
      this.store.transitionLiquidationAttempt(current.id, "Ambiguous", {
        submissionStatus: submitted.status,
        submissionResponseJson: submitted.responseJson,
        errorClassification: "hash_mismatch",
        errorMessage: "submit RPC returned a different transaction hash",
      });
      this.metrics.recordUnresolved(true);
      return;
    }
    current = await this.#recordSubmission(current, submitted);
    this.logger.info(
      {
        branch: attempt.branchId,
        component: "liquidation-worker",
        attemptId: attempt.id,
        submissionStatus: submitted.status,
      },
      "liquidation submission response persisted",
    );
    void this.alerts?.notify({
      severity: submitted.status === "ERROR" ? "error" : "info",
      eventClass: "liquidation_submission",
      branchId: attempt.branchId,
      incidentKey: attempt.id,
      message: "liquidation submission response persisted",
      fields: { attemptId: attempt.id, status: submitted.status },
    });
    if (current.state === "Failed" || current.state === "Ambiguous") return;
    await this.#confirm(current);
  }

  async #recordSubmission(
    attempt: LiquidationAttempt,
    submitted: SubmissionResult,
  ): Promise<LiquidationAttempt> {
    const patch = {
      submissionStatus: submitted.status,
      submissionResponseJson: submitted.responseJson,
    };
    if (submitted.status === "ERROR") {
      const failed = this.store.transitionLiquidationAttempt(attempt.id, "Failed", {
        ...patch,
        errorClassification: "submission_rejected",
        errorMessage: "submit RPC rejected the transaction",
      });
      this.metrics.recordLiquidationAttempt("failed", attempt.troveIds.length);
      this.metrics.recordUnresolved(false);
      recordLiquidationTerminal(
        {
          metrics: this.metrics,
          logger: this.logger,
          ...(this.alerts ? { alerts: this.alerts } : {}),
        },
        attempt,
        "failed",
      );
      this.#clearAttemptLease();
      return failed;
    }
    if (submitted.status === "TRY_AGAIN_LATER") {
      const ambiguous = this.store.transitionLiquidationAttempt(attempt.id, "Ambiguous", {
        ...patch,
        errorClassification: "submission_ambiguous",
        errorMessage: "submit RPC returned TRY_AGAIN_LATER after SendStarted",
      });
      this.metrics.recordUnresolved(true);
      return ambiguous;
    }
    return this.store.transitionLiquidationAttempt(attempt.id, "Submitted", patch);
  }

  async #confirm(attempt: LiquidationAttempt): Promise<void> {
    const deadline = Date.now() + this.config.runtime.transactionTimeoutSeconds * 1_000;
    for await (const { resolution } of pollTransaction(attempt, {
      deadline,
      intervalMs: this.config.runtime.confirmationPollMs,
      inclusiveDeadline: false,
      shouldContinue: () => !this.#stopped,
      resolve: (current) => this.executor.resolveOnce(current),
      reload: (current) => current,
    })) {
      if (resolution.status !== "pending") {
        this.#finalizeResolution(attempt, resolution);
        return;
      }
    }
    this.store.transitionLiquidationAttempt(attempt.id, "Ambiguous", {
      errorClassification: "confirmation_timeout",
      errorMessage: "transaction was not resolved before the confirmation timeout",
    });
    this.metrics.recordUnresolved(true);
    this.logger.warn(
      {
        branch: attempt.branchId,
        component: "liquidation-worker",
        attemptId: attempt.id,
        classification: "confirmation_timeout",
      },
      "liquidation confirmation timed out",
    );
    void this.alerts?.incident({
      severity: "error",
      eventClass: "liquidation_ambiguous",
      branchId: attempt.branchId,
      incidentKey: attempt.id,
      message: "liquidation confirmation timed out",
      fields: { attemptId: attempt.id },
    });
  }

  async #recover(attempt: LiquidationAttempt): Promise<void> {
    this.#lease = this.store.bindSignerLease(this.#requiredLease(), attempt.id);
    if (["Queued", "Simulating", "Simulated"].includes(attempt.state)) {
      this.store.transitionLiquidationAttempt(attempt.id, "Abandoned", {
        errorClassification: "restart_before_signing",
        errorMessage: "attempt was safely abandoned during startup recovery",
      });
      this.#clearAttemptLease();
      return;
    }
    if (attempt.state === "Signed") {
      await this.#sendSigned(attempt);
      await this.#reconcileRecoveredAttempt(attempt);
      return;
    }
    const resolution = await this.executor.resolveOnce(attempt);
    if (resolution.status === "pending") return;
    this.#finalizeResolution(attempt, resolution);
    await this.#reconcileRecoveredAttempt(attempt);
  }

  async #reconcileRecoveredAttempt(attempt: LiquidationAttempt): Promise<void> {
    const current = this.store.getLiquidationAttempt(attempt.id);
    if (!current || !["Confirmed", "Failed", "ExpiredUnobserved"].includes(current.state)) return;
    const branch = this.config.deployment.branches.find(
      (candidate) => candidate.id === attempt.branchId,
    );
    if (branch) await this.#reconcileAfterAttempt(branch);
  }

  #finalizeResolution(attempt: LiquidationAttempt, resolution: TransactionResolution): void {
    finalizeLiquidationAttempt(attempt, resolution, {
      store: this.store,
      metrics: this.metrics,
      logger: this.logger,
      ...(this.alerts ? { alerts: this.alerts } : {}),
      finishLease: () => this.#clearAttemptLease(),
    });
  }

  async #reconcileAfterAttempt(branch: NormalizedBranch): Promise<void> {
    try {
      const report = await this.reconciler.reconcile(branch);
      this.metrics.recordReconciliation(report);
    } catch (error) {
      this.logger.error(
        {
          branch: branch.id,
          component: "liquidation-worker",
          error: error instanceof Error ? error.message : String(error),
        },
        "post-liquidation reconciliation failed",
      );
    }
  }

  #requiredLease(): SignerLease {
    if (!this.#lease) throw new Error("signer lease is unavailable");
    return this.#lease;
  }

  #clearAttemptLease(): void {
    if (this.#lease) this.#lease = this.store.bindSignerLease(this.#lease, null);
  }
}
