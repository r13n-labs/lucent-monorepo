import { randomUUID } from "node:crypto";

import { redemptionNetworkFingerprint } from "../../shared/domain/network-identity.js";
import { runWithRpcPriority } from "../../shared/stellar/rpc-limiter.js";
import { pollTransaction } from "../../shared/stellar/transaction-polling.js";
import type { RedemptionAppConfig } from "../config/schema.js";
import type { RedemptionAttempt } from "../domain/attempt.js";
import { redemptionBatchLimit, withRedemptionBatch } from "../domain/batching.js";
import type { PreparedRedemption, RedemptionExecutor } from "../ports/redemption-executor.js";
import { RedemptionEnvelopeIntegrityError } from "../ports/redemption-executor.js";
import type { RedemptionReader, RedemptionSnapshot } from "../ports/redemption-reader.js";
import type { RedemptionSqliteStore } from "../storage/sqlite-store.js";
import { type DurableExecutionHooks, SimulatedProcessCrash } from "./fault-injection.js";
import { redemptionExecutionBlockers } from "./readiness.js";

export class RedemptionPolicyRejectedError extends Error {
  constructor(
    message: string,
    readonly blockers: readonly string[],
  ) {
    super(message);
    this.name = "RedemptionPolicyRejectedError";
  }
}

export type RedemptionExecutionHooks = DurableExecutionHooks & {
  validateSnapshot?(input: {
    snapshot: RedemptionSnapshot;
    signerBalance: bigint;
    starUsdBalance: bigint;
  }): Promise<void> | void;
  validatePrepared?(input: {
    snapshot: RedemptionSnapshot;
    prepared: PreparedRedemption;
    signerBalance: bigint;
    starUsdBalance: bigint;
  }): Promise<void> | void;
  authorizeSubmission?(): Promise<void> | void;
};

export type RedemptionExecutionOutcome = {
  mode: "recovery" | "simulation-only" | "submitted";
  attempt: RedemptionAttempt;
  projected: PreparedRedemption["projectedResult"] | null;
  evidence: {
    signerBalanceBefore: bigint;
    signerBalanceAfter: bigint | null;
    starUsdBalanceBefore: bigint;
    starUsdBalanceAfter: bigint | null;
    snapshotBefore: RedemptionSnapshot;
    snapshotAfter: RedemptionSnapshot | null;
  } | null;
};

export class RedemptionExecutionService {
  readonly networkFingerprint: string;
  readonly sourceAccount: string;

  constructor(
    private readonly config: RedemptionAppConfig,
    private readonly reader: RedemptionReader,
    private readonly executor: RedemptionExecutor,
    private readonly store: RedemptionSqliteStore,
  ) {
    if (!executor.sourceAccount) throw new Error("redemption execution requires a source account");
    this.sourceAccount = executor.sourceAccount;
    this.networkFingerprint = redemptionNetworkFingerprint(config.deployment);
  }

  async run(
    hooks: RedemptionExecutionHooks = {},
    attemptId?: string,
    amount = this.config.runtime.amount,
  ): Promise<RedemptionExecutionOutcome> {
    // Preparing, signing, submitting and resolving are acting, not monitoring: every request made
    // below queues ahead of background reads (see RpcLimiter).
    return runWithRpcPriority("execution", async () => {
      if (amount <= 0n || amount > (1n << 127n) - 1n) throw new Error("invalid redemption amount");
      const requestedAttemptId = attemptId ?? randomUUID();
      const existing = this.store.get(requestedAttemptId);
      if (existing) {
        if (
          existing.networkFingerprint !== this.networkFingerprint ||
          existing.sourceAccount !== this.sourceAccount ||
          existing.amount !== amount ||
          existing.maximumFee !== this.config.runtime.maximumFee
        ) {
          throw new Error(
            `redemption attempt ${requestedAttemptId} does not match this execution request`,
          );
        }
      }
      const recovered = await this.recoverActive();
      if (recovered) {
        if (attemptId && recovered.id !== requestedAttemptId) {
          throw new Error(`active redemption attempt ${recovered.id} must be reconciled first`);
        }
        return { mode: "recovery", attempt: recovered, projected: null, evidence: null };
      }
      if (existing) {
        const afterRecovery = this.store.get(requestedAttemptId);
        if (!afterRecovery)
          throw new Error(`redemption attempt ${requestedAttemptId} disappeared during recovery`);
        return {
          mode: "recovery",
          attempt: afterRecovery,
          projected: afterRecovery.result,
          evidence: null,
        };
      }

      const compatibilitySnapshot = await this.reader.readSnapshot(amount);
      const compatibilityBlockers = redemptionExecutionBlockers(
        compatibilitySnapshot,
        this.config.runtime.maximumFee,
      );
      if (compatibilityBlockers.length > 0) {
        throw new RedemptionPolicyRejectedError(
          `redemption preflight blocked: ${compatibilityBlockers.join("; ")}`,
          compatibilityBlockers,
        );
      }
      await this.executor.verifyDeployment(compatibilitySnapshot);
      // Deployment verification performs several network reads. Requote after it so policy and
      // preparation use the freshest practical view of routing, rates, price, and first target.
      const snapshot = await this.reader.readSnapshot(amount);
      const preflightBlockers = redemptionExecutionBlockers(
        snapshot,
        this.config.runtime.maximumFee,
      );
      if (preflightBlockers.length > 0) {
        throw new RedemptionPolicyRejectedError(
          `fresh redemption preflight blocked: ${preflightBlockers.join("; ")}`,
          preflightBlockers,
        );
      }
      const [signerBalanceBefore, starUsdBalanceBefore] = await Promise.all([
        this.executor.getSignerBalance(),
        this.executor.getStarUsdBalance(),
      ]);
      const requiredSignerBalance =
        this.config.runtime.minimumSignerBalanceStroops +
        this.config.runtime.maximumTransactionFeeStroops;
      if (signerBalanceBefore < requiredSignerBalance) {
        throw new Error(
          `signer XLM balance ${signerBalanceBefore} is below required ${requiredSignerBalance} including one transaction fee cap`,
        );
      }
      if (starUsdBalanceBefore < amount) {
        throw new Error(
          `signer starUSD balance ${starUsdBalanceBefore} is below requested ${amount}`,
        );
      }
      await hooks.validateSnapshot?.({
        snapshot,
        signerBalance: signerBalanceBefore,
        starUsdBalance: starUsdBalanceBefore,
      });

      let attempt = this.store.create({
        id: requestedAttemptId,
        networkFingerprint: this.networkFingerprint,
        sourceAccount: this.sourceAccount,
        amount,
        maximumFee: this.config.runtime.maximumFee,
        preflight: { snapshot, signerBalanceBefore, starUsdBalanceBefore },
      });
      await hooks.afterDurableCheckpoint?.("redemption-created");
      attempt = this.store.transition(attempt.id, "Simulating");
      await hooks.afterDurableCheckpoint?.("redemption-simulating");
      let prepared: PreparedRedemption;
      const maxIterations = redemptionBatchLimit(
        Math.min(snapshot.iterationLimit, snapshot.projection?.iterations || 1),
        snapshot.tokens.length,
      );
      try {
        prepared = await withRedemptionBatch(maxIterations, (iterations) =>
          this.executor.prepare(amount, this.config.runtime.maximumFee, iterations),
        );
        if (prepared.amount !== amount || prepared.maximumFee !== this.config.runtime.maximumFee) {
          throw new Error("authoritative simulation does not match the requested redemption call");
        }
        if (prepared.projectedResult.redeemedDebt <= 0n) {
          throw new Error("authoritative simulation returned zero redeemed debt");
        }
        if (
          !Number.isInteger(prepared.maxIterations) ||
          prepared.maxIterations < 1 ||
          prepared.maxIterations > maxIterations ||
          prepared.projectedResult.requestedDebt !== amount ||
          prepared.projectedResult.allocatedDebt < prepared.projectedResult.redeemedDebt ||
          prepared.projectedResult.allocatedDebt > prepared.projectedResult.requestedDebt ||
          prepared.projectedResult.redeemedDebt > prepared.projectedResult.requestedDebt ||
          prepared.projectedResult.collateralSent < 0n ||
          prepared.projectedResult.collateralFee < 0n ||
          prepared.projectedResult.branchesUsed < 1 ||
          prepared.projectedResult.branchesUsed > prepared.maxIterations
        ) {
          throw new Error("authoritative simulation returned an inconsistent redemption result");
        }
        if (prepared.simulationLedger < snapshot.ledgerStart) {
          throw new Error("authoritative simulation used a ledger older than the fresh quote");
        }
        if (prepared.totalFee > this.config.runtime.maximumTransactionFeeStroops) {
          throw new Error("authoritative simulation exceeded the transaction fee cap");
        }
        if (
          prepared.totalFee < 0n ||
          prepared.simulationLedger < 0n ||
          prepared.sourceSequence <= 0n ||
          prepared.inclusionFee < 0n ||
          prepared.resourceFee < 0n
        ) {
          throw new Error("authoritative simulation returned invalid transaction metadata");
        }
        if (prepared.maxTime <= BigInt(Math.floor(Date.now() / 1_000))) {
          throw new Error("authoritative simulation returned an already expired transaction");
        }
        attempt = this.store.transition(attempt.id, "Simulated", {
          simulationLedger: prepared.simulationLedger,
          simulationResultJson: prepared.simulationResultJson,
          sourceSequence: prepared.sourceSequence,
          maxTime: prepared.maxTime,
          totalFee: prepared.totalFee,
        });
        await hooks.afterDurableCheckpoint?.("redemption-simulated");
        await hooks.validatePrepared?.({
          snapshot,
          prepared,
          signerBalance: signerBalanceBefore,
          starUsdBalance: starUsdBalanceBefore,
        });
        if (!this.config.runtime.submitEnabled) {
          attempt = this.store.transition(attempt.id, "Abandoned", {
            errorClassification: "simulation_only",
            errorMessage: "submission deadman switch remained disabled",
          });
          return {
            mode: "simulation-only",
            attempt,
            projected: prepared.projectedResult,
            evidence: {
              signerBalanceBefore,
              signerBalanceAfter: null,
              starUsdBalanceBefore,
              starUsdBalanceAfter: null,
              snapshotBefore: snapshot,
              snapshotAfter: null,
            },
          };
        }
        await hooks.authorizeSubmission?.();
        const signed = await this.executor.sign(prepared);
        if (!signed.envelopeXdr || !/^[a-f0-9]{64}$/.test(signed.transactionHash)) {
          throw new Error("redemption signer returned invalid durable transaction material");
        }
        attempt = this.store.transition(attempt.id, "Signed", {
          signedEnvelopeXdr: signed.envelopeXdr,
          transactionHash: signed.transactionHash,
        });
        await hooks.afterDurableCheckpoint?.("redemption-signed");
        attempt = await this.#submitSigned(attempt, hooks);
      } catch (error) {
        if (error instanceof SimulatedProcessCrash) throw error;
        if (attempt.state === "Simulating") {
          attempt = this.store.transition(attempt.id, "SimulationRejected", {
            errorClassification:
              error instanceof Error && "classification" in error
                ? String(error.classification)
                : "simulation_failure",
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        } else if (attempt.state === "Simulated") {
          const policyRejected = error instanceof RedemptionPolicyRejectedError;
          attempt = this.store.transition(
            attempt.id,
            policyRejected ? "PolicyRejected" : "SimulationRejected",
            {
              errorClassification: policyRejected
                ? "policy_rejected"
                : error instanceof Error && "classification" in error
                  ? String(error.classification)
                  : "pre_submission_failure",
              errorMessage: error instanceof Error ? error.message : String(error),
            },
          );
        }
        throw error;
      }

      const [signerAfter, starUsdAfter, snapshotAfter] = await Promise.allSettled([
        this.executor.getSignerBalance(),
        this.executor.getStarUsdBalance(),
        this.reader.readSnapshot(amount),
      ]);
      return {
        mode: "submitted",
        attempt,
        projected: prepared.projectedResult,
        evidence: {
          signerBalanceBefore,
          signerBalanceAfter: signerAfter.status === "fulfilled" ? signerAfter.value : null,
          starUsdBalanceBefore,
          starUsdBalanceAfter: starUsdAfter.status === "fulfilled" ? starUsdAfter.value : null,
          snapshotBefore: snapshot,
          snapshotAfter: snapshotAfter.status === "fulfilled" ? snapshotAfter.value : null,
        },
      };
    });
  }

  async recoverActive(): Promise<RedemptionAttempt | null> {
    // Preparing, signing, submitting and resolving are acting, not monitoring: every request made
    // below queues ahead of background reads (see RpcLimiter).
    return runWithRpcPriority("execution", async () => {
      const active = this.store.listActive(this.networkFingerprint, this.sourceAccount);
      if (active.length > 1) throw new Error("multiple active redemption attempts require repair");
      const unresolved = active[0];
      if (!unresolved) return null;
      if (!this.config.runtime.submitEnabled) {
        throw new Error(
          `simulation-only process cannot mutate active redemption attempt ${unresolved.id}`,
        );
      }
      if (["Created", "Simulating", "Simulated"].includes(unresolved.state)) {
        this.store.transition(unresolved.id, "Abandoned", {
          errorClassification: "safe_startup_recovery",
          errorMessage: "attempt had not been signed before process restart",
        });
        return null;
      }
      if (unresolved.state === "Signed") {
        if (unresolved.maxTime && BigInt(Math.floor(Date.now() / 1_000)) > unresolved.maxTime) {
          return this.store.transition(unresolved.id, "ExpiredUnobserved", {
            errorClassification: "expired_before_send",
            errorMessage: "persisted signed transaction expired before submission began",
          });
        }
        return this.#submitSigned(unresolved);
      }
      return this.#resolveUntilTerminal(unresolved);
    });
  }

  async #submitSigned(
    attempt: RedemptionAttempt,
    hooks: DurableExecutionHooks = {},
  ): Promise<RedemptionAttempt> {
    if (
      !attempt.signedEnvelopeXdr ||
      !attempt.transactionHash ||
      !attempt.sourceSequence ||
      !attempt.maxTime
    ) {
      throw new Error(`signed attempt ${attempt.id} has incomplete persisted recovery metadata`);
    }
    let sending = this.store.transition(attempt.id, "SendStarted", {
      sendStartedAt: new Date().toISOString(),
    });
    await hooks.afterDurableCheckpoint?.("redemption-send-started");
    try {
      const submission = await this.executor.submit(
        attempt.signedEnvelopeXdr,
        attempt.transactionHash,
      );
      if (submission.hash !== attempt.transactionHash) {
        throw new Error("RPC returned a hash different from the persisted signed transaction hash");
      }
      if (submission.status !== "PENDING" && submission.status !== "DUPLICATE") {
        throw new Error(`RPC rejected redemption submission with status ${submission.status}`);
      }
      await hooks.afterDurableCheckpoint?.("redemption-network-accepted");
      sending = this.store.transition(attempt.id, "Submitted", {
        submissionStatus: submission.status,
        submissionResponseJson: submission.responseJson,
      });
      await hooks.afterDurableCheckpoint?.("redemption-submitted");
    } catch (error) {
      if (error instanceof SimulatedProcessCrash) throw error;
      if (error instanceof RedemptionEnvelopeIntegrityError) {
        return this.store.transition(attempt.id, "Failed", {
          errorClassification: "envelope_integrity_failure",
          errorMessage: error.message,
        });
      }
      sending = this.store.transition(attempt.id, "Ambiguous", {
        errorClassification: "submission_uncertain",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
    return this.#resolveUntilTerminal(sending, hooks);
  }

  async #resolveUntilTerminal(
    attempt: RedemptionAttempt,
    hooks: DurableExecutionHooks = {},
  ): Promise<RedemptionAttempt> {
    const deadline = Date.now() + (this.config.runtime.transactionTimeoutSeconds + 30) * 1_000;
    if (!attempt.transactionHash) throw new Error(`attempt ${attempt.id} has no transaction hash`);
    for await (const { attempt: current, resolution } of pollTransaction(attempt, {
      deadline,
      intervalMs: this.config.runtime.confirmationPollMs,
      resolve: (current) => this.executor.resolveOnce(current),
      reload: (current) => {
        const persisted = this.store.get(current.id);
        if (!persisted) throw new Error(`attempt ${current.id} disappeared during confirmation`);
        return persisted;
      },
    })) {
      if (resolution.status === "confirmed") {
        if (!resolution.result) {
          return this.store.transition(current.id, "Ambiguous", {
            confirmedLedger: resolution.ledger,
            errorClassification: "confirmed_result_missing",
            errorMessage: "transaction confirmed but its redemption result could not be decoded",
          });
        }
        const confirmed = this.store.transition(current.id, "Confirmed", {
          result: resolution.result,
          confirmedLedger: resolution.ledger,
          actualFeeStroops: resolution.actualFeeStroops ?? null,
        });
        await hooks.afterDurableCheckpoint?.("redemption-confirmed");
        return confirmed;
      }
      if (resolution.status === "failed") {
        return this.store.transition(current.id, "Failed", {
          confirmedLedger: resolution.ledger,
          actualFeeStroops: resolution.actualFeeStroops ?? null,
          errorClassification: "on_chain_failure",
          errorMessage: resolution.error,
        });
      }
      if (resolution.status === "expired-unobserved") {
        return this.store.transition(current.id, "ExpiredUnobserved", {
          errorClassification: "expired_unobserved",
          errorMessage: "transaction was absent after expiry and its source sequence was unused",
        });
      }
      if (resolution.status === "ambiguous") {
        return this.store.transition(current.id, "Ambiguous", {
          errorClassification: "recovery_ambiguous",
          errorMessage: resolution.reason,
        });
      }
    }
    return this.store.transition(attempt.id, "Ambiguous", {
      errorClassification: "confirmation_timeout",
      errorMessage: "transaction was not conclusively resolved before the confirmation deadline",
    });
  }
}
