import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

import { ttlDeploymentFingerprint } from "../../shared/domain/network-identity.js";
import { bigintJson as safeJson } from "../../shared/serialization/json.js";
import { runWithRpcPriority } from "../../shared/stellar/rpc-limiter.js";
import { pollTransaction } from "../../shared/stellar/transaction-polling.js";
import type { TtlAppConfig } from "../config/types.js";
import type { TtlRenewalAttempt } from "../domain/renewal-attempt.js";
import { type TtlRenewalBatch, createTtlRenewalBatch } from "../domain/renewal-plan.js";
import type { TtlAuditSnapshot } from "../domain/ttl-target.js";
import type { TtlRenewalExecutor } from "../ports/renewal-executor.js";
import { TtlRenewalEnvelopeIntegrityError } from "../ports/renewal-executor.js";
import type { TtlRenewalStore } from "../ports/renewal-store.js";
import type { TtlAuditor } from "../ports/ttl-auditor.js";
import { SimulatedTtlProcessCrash, type TtlRenewalCheckpoint } from "./fault-injection.js";

export type { TtlRenewalCheckpoint } from "./fault-injection.js";

export type TtlRenewalExecutionHooks = {
  afterDurableCheckpoint?(checkpoint: TtlRenewalCheckpoint): Promise<void> | void;
  authorizeSubmission?(): Promise<void> | void;
};

export type TtlRenewalExecutionOutcome = {
  mode: "recovery" | "simulation-only" | "submitted";
  attempt: TtlRenewalAttempt;
  postcondition: TtlAuditSnapshot | null;
};

export class TtlRenewalPolicyRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TtlRenewalPolicyRejectedError";
  }
}

export function ttlNetworkFingerprint(config: TtlAppConfig): string {
  return ttlDeploymentFingerprint(config.deployment);
}

export class TtlRenewalExecutionService {
  readonly networkFingerprint: string;
  readonly sourceAccount: string;

  constructor(
    private readonly config: TtlAppConfig,
    private readonly auditor: TtlAuditor,
    private readonly executor: TtlRenewalExecutor,
    private readonly store: TtlRenewalStore,
  ) {
    this.sourceAccount = executor.sourceAccount;
    this.networkFingerprint = ttlNetworkFingerprint(config);
  }

  async run(
    batch: TtlRenewalBatch,
    hooks: TtlRenewalExecutionHooks = {},
    attemptId?: string,
  ): Promise<TtlRenewalExecutionOutcome> {
    // Preparing, signing, submitting and resolving are acting, not monitoring: every request made
    // below queues ahead of background reads (see RpcLimiter).
    return runWithRpcPriority("execution", async () => {
      const attemptIdRoot = attemptId ?? randomUUID();
      const existingRoot = this.store.getAttempt(attemptIdRoot);
      if (existingRoot) this.#assertAttemptMatches(existingRoot, batch);
      const recovered = await this.recoverActive();
      if (recovered) {
        if (attemptId && recovered.id !== attemptIdRoot) {
          try {
            this.#assertAttemptMatches(recovered, batch);
          } catch {
            throw new Error(`active TTL renewal attempt ${recovered.id} must be reconciled first`);
          }
        }
        return { mode: "recovery", attempt: recovered, postcondition: null };
      }

      let requestedAttemptId = attemptIdRoot;
      for (let retry = 0; retry <= 1_000; retry += 1) {
        const existing = this.store.getAttempt(requestedAttemptId);
        if (!existing) break;
        this.#assertAttemptMatches(existing, batch);
        if (
          existing.state !== "Abandoned" ||
          existing.errorClassification !== "safe_startup_recovery"
        ) {
          return { mode: "recovery", attempt: existing, postcondition: null };
        }
        requestedAttemptId = `${attemptIdRoot}:retry-${retry + 1}`;
        if (retry === 1_000) {
          throw new Error(`TTL renewal attempt ${attemptIdRoot} exceeded its safe retry limit`);
        }
      }

      const snapshot = await this.auditor.audit();
      const refreshedBatch = this.#revalidateBatch(batch, snapshot);
      const signerBalance = await this.executor.getSignerBalance();
      const requiredBalance =
        this.config.runtime.minimumSignerBalanceStroops +
        this.config.runtime.maximumTransactionFeeStroops;
      if (signerBalance < requiredBalance) {
        throw new TtlRenewalPolicyRejectedError(
          `TTL signer balance ${signerBalance} is below required ${requiredBalance}`,
        );
      }

      let attempt = this.store.createAttempt({
        id: requestedAttemptId,
        networkFingerprint: this.networkFingerprint,
        sourceAccount: this.sourceAccount,
        batch: refreshedBatch,
        preflight: { snapshot, signerBalance },
      });
      await hooks.afterDurableCheckpoint?.("ttl-created");
      attempt = this.store.transitionAttempt(attempt.id, "Simulating");
      await hooks.afterDurableCheckpoint?.("ttl-simulating");
      try {
        const prepared = await this.executor.prepare(refreshedBatch);
        if (
          prepared.batch.fingerprint !== refreshedBatch.fingerprint ||
          prepared.batch.extendTo !== this.config.runtime.targetLedgers ||
          prepared.simulationLedger < snapshot.latestLedger ||
          prepared.sourceSequence <= 0n ||
          prepared.totalFee < 0n ||
          prepared.totalFee > this.config.runtime.maximumTransactionFeeStroops ||
          prepared.maxTime <= BigInt(Math.floor(Date.now() / 1_000))
        ) {
          throw new Error("authoritative TTL simulation returned inconsistent metadata");
        }
        attempt = this.store.transitionAttempt(attempt.id, "Simulated", {
          simulationLedger: prepared.simulationLedger,
          simulationResultJson: prepared.simulationResultJson,
          sourceSequence: prepared.sourceSequence,
          minTime: prepared.minTime,
          maxTime: prepared.maxTime,
          inclusionFee: prepared.inclusionFee,
          resourceFee: prepared.resourceFee,
          totalFee: prepared.totalFee,
        });
        await hooks.afterDurableCheckpoint?.("ttl-simulated");
        if (!this.config.runtime.submitEnabled) {
          attempt = this.store.transitionAttempt(attempt.id, "Abandoned", {
            errorClassification: "simulation_only",
            errorMessage: "TTL submission deadman switch remained disabled",
          });
          return { mode: "simulation-only", attempt, postcondition: null };
        }
        const spendWindowStart = new Date(Date.now() - 24 * 60 * 60 * 1_000).toISOString();
        const rollingSpend = this.store.getSpendSince(spendWindowStart);
        if (
          rollingSpend.feeStroops + prepared.totalFee >
          this.config.runtime.emergencyBudgetStroops
        ) {
          throw new TtlRenewalPolicyRejectedError(
            `TTL rolling spend ${rollingSpend.feeStroops} plus prepared fee ${prepared.totalFee} exceeds emergency budget ${this.config.runtime.emergencyBudgetStroops}`,
          );
        }
        await hooks.authorizeSubmission?.();
        const signed = await this.executor.sign(prepared);
        if (!signed.envelopeXdr || !/^[a-f0-9]{64}$/.test(signed.transactionHash)) {
          throw new Error("TTL signer returned invalid durable transaction material");
        }
        attempt = this.store.transitionAttempt(attempt.id, "Signed", {
          signedEnvelopeXdr: signed.envelopeXdr,
          transactionHash: signed.transactionHash,
        });
        await hooks.afterDurableCheckpoint?.("ttl-signed");
        return await this.#submitSigned(attempt, hooks);
      } catch (error) {
        if (error instanceof SimulatedTtlProcessCrash) throw error;
        if (attempt.state === "Simulating" || attempt.state === "Simulated") {
          this.store.transitionAttempt(
            attempt.id,
            attempt.state === "Simulating" ? "SimulationRejected" : "Failed",
            {
              errorClassification:
                error instanceof Error && "classification" in error
                  ? String(error.classification)
                  : "pre_submission_failure",
              errorMessage: error instanceof Error ? error.message : String(error),
            },
          );
        }
        throw error;
      }
    });
  }

  async recoverActive(): Promise<TtlRenewalAttempt | null> {
    // Preparing, signing, submitting and resolving are acting, not monitoring: every request made
    // below queues ahead of background reads (see RpcLimiter).
    return runWithRpcPriority("execution", async () => {
      const active = this.store.listActiveAttempts(this.networkFingerprint, this.sourceAccount);
      if (active.length > 1) throw new Error("multiple active TTL renewal attempts require repair");
      const attempt = active[0];
      if (!attempt) return null;
      if (["Created", "Simulating", "Simulated"].includes(attempt.state)) {
        this.store.transitionAttempt(attempt.id, "Abandoned", {
          errorClassification: "safe_startup_recovery",
          errorMessage: "TTL attempt had not been signed before restart",
        });
        return null;
      }
      if (!this.config.runtime.submitEnabled) {
        throw new Error(
          `simulation-only process cannot reconcile signed TTL attempt ${attempt.id}`,
        );
      }
      if (attempt.state === "Signed") {
        if (attempt.maxTime && BigInt(Math.floor(Date.now() / 1_000)) > attempt.maxTime) {
          return this.store.transitionAttempt(attempt.id, "ExpiredUnobserved", {
            errorClassification: "expired_before_send",
            errorMessage: "persisted TTL transaction expired before submission began",
          });
        }
        return (await this.#submitSigned(attempt)).attempt;
      }
      return (await this.#resolveUntilTerminal(attempt)).attempt;
    });
  }

  #assertAttemptMatches(attempt: TtlRenewalAttempt, batch: TtlRenewalBatch): void {
    if (
      attempt.networkFingerprint !== this.networkFingerprint ||
      attempt.sourceAccount !== this.sourceAccount ||
      attempt.planFingerprint !== batch.fingerprint ||
      attempt.extendTo !== batch.extendTo
    ) {
      throw new Error(`TTL renewal attempt ${attempt.id} does not match this execution request`);
    }
  }

  #revalidateBatch(batch: TtlRenewalBatch, snapshot: TtlAuditSnapshot): TtlRenewalBatch {
    if (!snapshot.staticInventoryComplete) {
      throw new TtlRenewalPolicyRejectedError(
        "TTL renewal preflight has incomplete static inventory",
      );
    }
    if (
      batch.targets.some((target) => target.kind === "persistent_contract_data") &&
      snapshot.persistentCoverage !== "complete"
    ) {
      throw new TtlRenewalPolicyRejectedError(
        "persistent TTL renewal preflight has incomplete inventory coverage",
      );
    }
    const currentById = new Map(snapshot.targets.map((target) => [target.id, target]));
    const refreshed = batch.targets.map((planned) => {
      const current = currentById.get(planned.id);
      if (!current || current.ledgerKeyXdr !== planned.ledgerKeyXdr) {
        throw new TtlRenewalPolicyRejectedError(`TTL target ${planned.id} changed or disappeared`);
      }
      if (
        current.remainingLedgers === null ||
        current.remainingLedgers > this.config.runtime.thresholds.renewalLedgers
      ) {
        throw new TtlRenewalPolicyRejectedError(
          `TTL target ${planned.id} is no longer at or below the renewal threshold`,
        );
      }
      return current;
    });
    const result = createTtlRenewalBatch(batch.extendTo, refreshed);
    if (result.fingerprint !== batch.fingerprint) {
      throw new TtlRenewalPolicyRejectedError("TTL renewal batch scope changed during preflight");
    }
    return result;
  }

  async #submitSigned(
    attempt: TtlRenewalAttempt,
    hooks: TtlRenewalExecutionHooks = {},
  ): Promise<TtlRenewalExecutionOutcome> {
    let sending = this.store.transitionAttempt(attempt.id, "SendStarted", {
      sendStartedAt: new Date().toISOString(),
    });
    await hooks.afterDurableCheckpoint?.("ttl-send-started");
    try {
      const submission = await this.executor.submit(sending);
      if (submission.hash !== sending.transactionHash) {
        throw new Error("RPC returned a hash different from the signed TTL transaction hash");
      }
      if (submission.status === "ERROR") {
        const failed = this.store.transitionAttempt(sending.id, "Failed", {
          submissionStatus: submission.status,
          submissionResponseJson: submission.responseJson,
          errorClassification: "submission_rejected",
          errorMessage: `TTL renewal submission was conclusively rejected (${submission.errorResult ?? "unknown result"})`,
        });
        return { mode: "submitted", attempt: failed, postcondition: null };
      }
      if (submission.status !== "PENDING" && submission.status !== "DUPLICATE") {
        throw new Error(`RPC rejected TTL renewal with status ${submission.status}`);
      }
      await hooks.afterDurableCheckpoint?.("ttl-network-accepted");
      sending = this.store.transitionAttempt(sending.id, "Submitted", {
        submissionStatus: submission.status,
        submissionResponseJson: submission.responseJson,
      });
      await hooks.afterDurableCheckpoint?.("ttl-submitted");
    } catch (error) {
      if (error instanceof SimulatedTtlProcessCrash) throw error;
      if (error instanceof TtlRenewalEnvelopeIntegrityError) {
        const failed = this.store.transitionAttempt(sending.id, "Failed", {
          errorClassification: "envelope_integrity_failure",
          errorMessage: error.message,
        });
        return { mode: "submitted", attempt: failed, postcondition: null };
      }
      sending = this.store.transitionAttempt(sending.id, "Ambiguous", {
        errorClassification: "submission_uncertain",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
    return this.#resolveUntilTerminal(sending, hooks);
  }

  async #resolveUntilTerminal(
    attempt: TtlRenewalAttempt,
    hooks: TtlRenewalExecutionHooks = {},
  ): Promise<TtlRenewalExecutionOutcome> {
    const deadline = Date.now() + (this.config.runtime.transactionTimeoutSeconds + 30) * 1_000;
    for await (const { attempt: current, resolution } of pollTransaction(attempt, {
      deadline,
      intervalMs: this.config.runtime.confirmationPollMs,
      resolve: (current) => this.executor.resolveOnce(current),
      reload: (current) => {
        const persisted = this.store.getAttempt(current.id);
        if (!persisted)
          throw new Error(`TTL attempt ${current.id} disappeared during confirmation`);
        return persisted;
      },
    })) {
      if (resolution.status === "confirmed") {
        const requiredRemaining =
          BigInt(current.extendTo) > this.config.runtime.postconditionToleranceLedgers
            ? BigInt(current.extendTo) - this.config.runtime.postconditionToleranceLedgers
            : 0n;
        const postconditionDeadline = Date.now() + this.config.runtime.submitRpcTimeoutMs;
        const failedTargets = (snapshot: TtlAuditSnapshot): string[] => {
          const byId = new Map(snapshot.targets.map((target) => [target.id, target]));
          return current.targetIds.filter((id) => {
            const target = byId.get(id);
            return (
              !target ||
              target.remainingLedgers === null ||
              target.remainingLedgers < requiredRemaining
            );
          });
        };
        let postcondition = await this.auditor.audit();
        let failed = failedTargets(postcondition);
        while (failed.length > 0 && Date.now() < postconditionDeadline) {
          await wait(this.config.runtime.confirmationPollMs);
          postcondition = await this.auditor.audit();
          failed = failedTargets(postcondition);
        }
        const patch = {
          confirmedLedger: resolution.ledger,
          actualFeeStroops: resolution.actualFeeStroops ?? null,
          postconditionJson: safeJson({
            observedAt: postcondition.observedAt,
            latestLedger: postcondition.latestLedger,
            requiredRemaining,
            failedTargetIds: failed,
          }),
        };
        if (failed.length > 0) {
          const terminal = this.store.transitionAttempt(current.id, "PostconditionFailed", {
            ...patch,
            errorClassification: "postcondition_failure",
            errorMessage: `${failed.length} TTL targets did not reach the requested floor`,
          });
          return { mode: "submitted", attempt: terminal, postcondition };
        }
        const confirmed = this.store.transitionAttempt(current.id, "Confirmed", patch);
        await hooks.afterDurableCheckpoint?.("ttl-confirmed");
        return { mode: "submitted", attempt: confirmed, postcondition };
      }
      if (resolution.status === "failed") {
        const failed = this.store.transitionAttempt(current.id, "Failed", {
          confirmedLedger: resolution.ledger,
          actualFeeStroops: resolution.actualFeeStroops ?? null,
          errorClassification: "on_chain_failure",
          errorMessage: resolution.error,
        });
        return { mode: "submitted", attempt: failed, postcondition: null };
      }
      if (resolution.status === "expired-unobserved") {
        const expired = this.store.transitionAttempt(current.id, "ExpiredUnobserved", {
          errorClassification: "expired_unobserved",
          errorMessage: "TTL transaction was absent after expiry and its sequence was unused",
        });
        return { mode: "submitted", attempt: expired, postcondition: null };
      }
      if (resolution.status === "ambiguous") {
        const ambiguous = this.store.transitionAttempt(current.id, "Ambiguous", {
          errorClassification: "recovery_ambiguous",
          errorMessage: resolution.reason,
        });
        return { mode: "submitted", attempt: ambiguous, postcondition: null };
      }
    }
    const ambiguous = this.store.transitionAttempt(attempt.id, "Ambiguous", {
      errorClassification: "confirmation_timeout",
      errorMessage: "TTL transaction was not resolved before the confirmation deadline",
    });
    return { mode: "submitted", attempt: ambiguous, postcondition: null };
  }
}
