import { runWithRpcPriority } from "../../shared/stellar/rpc-limiter.js";
import { pollTransaction } from "../../shared/stellar/transaction-polling.js";
import type { SwapAttempt } from "../domain/swap-attempt.js";
import type { PreparedSwap, SwapExecutor, SwapQuote } from "../ports/swap-executor.js";
import { SwapEnvelopeIntegrityError } from "../ports/swap-executor.js";
import type { RedemptionSqliteStore } from "../storage/sqlite-store.js";
import { type DurableExecutionHooks, SimulatedProcessCrash } from "./fault-injection.js";

export type SwapExecutionOutcome = {
  mode: "recovery" | "simulation-only" | "submitted";
  attempt: SwapAttempt;
  projectedAmountOut: bigint | null;
};

export type SwapExecutionOptions = {
  submitEnabled: boolean;
  maximumTransactionFee: bigint;
  transactionTimeoutSeconds: number;
  confirmationPollMs: number;
};

function sameQuote(left: SwapQuote, right: SwapQuote): boolean {
  return (
    left.leg === right.leg &&
    left.kind === right.kind &&
    left.inputToken === right.inputToken &&
    left.outputToken === right.outputToken &&
    left.amountIn === right.amountIn &&
    left.quotedAmountOut === right.quotedAmountOut &&
    left.minimumAmountOut === right.minimumAmountOut &&
    left.swapChainXdr === right.swapChainXdr &&
    left.quotedAt === right.quotedAt &&
    left.route.length === right.route.length &&
    left.route.every((hop, index) => {
      const other = right.route[index];
      return (
        other !== undefined &&
        hop.poolId === other.poolId &&
        hop.poolHash === other.poolHash &&
        hop.tokenIn === other.tokenIn &&
        hop.tokenOut === other.tokenOut
      );
    })
  );
}

export class SwapExecutionService {
  readonly sourceAccount: string;

  constructor(
    readonly networkFingerprint: string,
    private readonly executor: SwapExecutor,
    private readonly store: RedemptionSqliteStore,
    private readonly options: SwapExecutionOptions,
  ) {
    if (!executor.sourceAccount) throw new Error("swap execution requires a source account");
    this.sourceAccount = executor.sourceAccount;
  }

  async run(
    cycleId: string,
    attemptId: string,
    quote: SwapQuote,
    authorizeSubmission?: () => Promise<void> | void,
    hooks: DurableExecutionHooks = {},
  ): Promise<SwapExecutionOutcome> {
    // Preparing, signing, submitting and resolving are acting, not monitoring: every request made
    // below queues ahead of background reads (see RpcLimiter).
    return runWithRpcPriority("execution", async () => {
      const existing = this.store.getSwap(attemptId);
      let attempt = existing;
      if (existing) {
        if (existing.cycleId !== cycleId)
          throw new Error(`swap attempt ${attemptId} belongs to another cycle`);
        if (!sameQuote(existing.quote, quote)) {
          throw new Error(`swap attempt ${attemptId} does not match its parent cycle quote`);
        }
      }

      const recovered = await this.recoverActive();
      if (recovered) {
        if (recovered.id !== attemptId) {
          throw new Error(
            `active swap attempt ${recovered.id} must be reconciled before ${attemptId}`,
          );
        }
        return { mode: "recovery", attempt: recovered, projectedAmountOut: recovered.amountOut };
      }

      if (existing) {
        const afterRecovery = this.store.getSwap(existing.id);
        if (!afterRecovery)
          throw new Error(`swap attempt ${existing.id} disappeared during recovery`);
        if (afterRecovery.completedAt) {
          return {
            mode: "recovery",
            attempt: afterRecovery,
            projectedAmountOut: afterRecovery.amountOut,
          };
        }
        attempt = afterRecovery;
      }

      if (attempt?.completedAt) {
        return { mode: "recovery", attempt, projectedAmountOut: attempt.amountOut };
      }
      if (!attempt) {
        attempt = this.store.createSwap({
          id: attemptId,
          cycleId,
          networkFingerprint: this.networkFingerprint,
          sourceAccount: this.sourceAccount,
          quote,
        });
        await hooks.afterDurableCheckpoint?.("swap-created");
      }
      attempt = this.store.transitionSwap(attempt.id, "Simulating");
      await hooks.afterDurableCheckpoint?.("swap-simulating");
      let prepared: PreparedSwap;
      try {
        prepared = await this.executor.prepare(attempt.quote);
        if (
          !sameQuote(prepared.quote, attempt.quote) ||
          prepared.projectedAmountOut < attempt.quote.minimumAmountOut
        ) {
          throw new Error("authoritative swap simulation violated the persisted quote bounds");
        }
        if (prepared.totalFee < 0n || prepared.totalFee > this.options.maximumTransactionFee) {
          throw new Error("authoritative swap simulation exceeded the transaction fee cap");
        }
        if (
          prepared.simulationLedger < 0n ||
          prepared.sourceSequence <= 0n ||
          prepared.inclusionFee < 0n ||
          prepared.resourceFee < 0n
        ) {
          throw new Error("authoritative swap simulation returned invalid transaction metadata");
        }
        if (prepared.maxTime <= BigInt(Math.floor(Date.now() / 1_000))) {
          throw new Error("authoritative swap simulation returned an expired transaction");
        }
        attempt = this.store.transitionSwap(attempt.id, "Simulated", {
          simulationLedger: prepared.simulationLedger,
          simulationResultJson: prepared.simulationResultJson,
          sourceSequence: prepared.sourceSequence,
          maxTime: prepared.maxTime,
          totalFee: prepared.totalFee,
        });
        await hooks.afterDurableCheckpoint?.("swap-simulated");
        if (!this.options.submitEnabled) {
          attempt = this.store.transitionSwap(attempt.id, "Abandoned", {
            errorClassification: "simulation_only",
            errorMessage: "submission deadman switch remained disabled",
          });
          return {
            mode: "simulation-only",
            attempt,
            projectedAmountOut: prepared.projectedAmountOut,
          };
        }
        await authorizeSubmission?.();
        if (prepared.maxTime <= BigInt(Math.floor(Date.now() / 1_000))) {
          throw new Error("prepared swap expired during pre-signature validation");
        }
        const signed = await this.executor.sign(prepared);
        if (!signed.envelopeXdr || !/^[a-f0-9]{64}$/.test(signed.transactionHash)) {
          throw new Error("swap signer returned invalid durable transaction material");
        }
        attempt = this.store.transitionSwap(attempt.id, "Signed", {
          signedEnvelopeXdr: signed.envelopeXdr,
          transactionHash: signed.transactionHash,
        });
        await hooks.afterDurableCheckpoint?.("swap-signed");
        attempt = await this.#submitSigned(attempt, hooks);
        return { mode: "submitted", attempt, projectedAmountOut: prepared.projectedAmountOut };
      } catch (error) {
        if (error instanceof SimulatedProcessCrash) throw error;
        if (attempt.state === "Simulating") {
          this.store.transitionSwap(attempt.id, "SimulationRejected", {
            errorClassification:
              error instanceof Error && "classification" in error
                ? String(error.classification)
                : "simulation_failure",
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        } else if (attempt.state === "Simulated") {
          this.store.transitionSwap(attempt.id, "SimulationRejected", {
            errorClassification: "pre_submission_failure",
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
    });
  }

  async recoverActive(): Promise<SwapAttempt | null> {
    // Preparing, signing, submitting and resolving are acting, not monitoring: every request made
    // below queues ahead of background reads (see RpcLimiter).
    return runWithRpcPriority("execution", async () => {
      const active = this.store.listActiveSwaps(this.networkFingerprint, this.sourceAccount);
      if (active.length > 1) throw new Error("multiple active swap attempts require repair");
      const unresolved = active[0];
      if (!unresolved) return null;
      if (["Created", "Simulating", "Simulated"].includes(unresolved.state)) {
        this.store.transitionSwap(unresolved.id, "Abandoned", {
          errorClassification: "safe_startup_recovery",
          errorMessage: "swap attempt had not been signed before process restart",
        });
        return null;
      }
      if (unresolved.state === "Signed") {
        if (!this.options.submitEnabled) {
          throw new Error(
            `signed swap attempt ${unresolved.id} requires submission or expiry recovery`,
          );
        }
        if (unresolved.maxTime && BigInt(Math.floor(Date.now() / 1_000)) > unresolved.maxTime) {
          return this.store.transitionSwap(unresolved.id, "ExpiredUnobserved", {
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
    attempt: SwapAttempt,
    hooks: DurableExecutionHooks = {},
  ): Promise<SwapAttempt> {
    if (
      !attempt.signedEnvelopeXdr ||
      !attempt.transactionHash ||
      !attempt.sourceSequence ||
      !attempt.maxTime
    ) {
      throw new Error(`signed swap attempt ${attempt.id} has incomplete recovery metadata`);
    }
    let sending = this.store.transitionSwap(attempt.id, "SendStarted", {
      sendStartedAt: new Date().toISOString(),
    });
    await hooks.afterDurableCheckpoint?.("swap-send-started");
    try {
      const submission = await this.executor.submit(
        attempt.signedEnvelopeXdr,
        attempt.transactionHash,
      );
      if (submission.hash !== attempt.transactionHash) {
        throw new Error("RPC returned a hash different from the persisted swap transaction hash");
      }
      if (submission.status !== "PENDING" && submission.status !== "DUPLICATE") {
        throw new Error(`RPC rejected swap submission with status ${submission.status}`);
      }
      await hooks.afterDurableCheckpoint?.("swap-network-accepted");
      sending = this.store.transitionSwap(attempt.id, "Submitted", {
        submissionStatus: submission.status,
        submissionResponseJson: submission.responseJson,
      });
      await hooks.afterDurableCheckpoint?.("swap-submitted");
    } catch (error) {
      if (error instanceof SimulatedProcessCrash) throw error;
      if (error instanceof SwapEnvelopeIntegrityError) {
        return this.store.transitionSwap(attempt.id, "Failed", {
          errorClassification: "envelope_integrity_failure",
          errorMessage: error.message,
        });
      }
      sending = this.store.transitionSwap(attempt.id, "Ambiguous", {
        errorClassification: "submission_uncertain",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
    return this.#resolveUntilTerminal(sending, hooks);
  }

  async #resolveUntilTerminal(
    attempt: SwapAttempt,
    hooks: DurableExecutionHooks = {},
  ): Promise<SwapAttempt> {
    const deadline = Date.now() + (this.options.transactionTimeoutSeconds + 30) * 1_000;
    for await (const { attempt: current, resolution } of pollTransaction(attempt, {
      deadline,
      intervalMs: this.options.confirmationPollMs,
      resolve: (current) => this.executor.resolveOnce(current),
      reload: (current) => {
        const persisted = this.store.getSwap(current.id);
        if (!persisted)
          throw new Error(`swap attempt ${current.id} disappeared during confirmation`);
        return persisted;
      },
    })) {
      if (resolution.status === "confirmed") {
        const confirmed = this.store.transitionSwap(current.id, "Confirmed", {
          amountOut: resolution.amountOut,
          confirmedLedger: resolution.ledger,
          actualFeeStroops: resolution.actualFeeStroops ?? null,
        });
        await hooks.afterDurableCheckpoint?.("swap-confirmed");
        return confirmed;
      }
      if (resolution.status === "failed") {
        return this.store.transitionSwap(current.id, "Failed", {
          confirmedLedger: resolution.ledger,
          actualFeeStroops: resolution.actualFeeStroops ?? null,
          errorClassification: "on_chain_failure",
          errorMessage: resolution.error,
        });
      }
      if (resolution.status === "expired-unobserved") {
        return this.store.transitionSwap(current.id, "ExpiredUnobserved", {
          errorClassification: "expired_unobserved",
          errorMessage: "transaction was absent after expiry and its source sequence was unused",
        });
      }
      if (resolution.status === "ambiguous") {
        return this.store.transitionSwap(current.id, "Ambiguous", {
          errorClassification: "recovery_ambiguous",
          errorMessage: resolution.reason,
        });
      }
    }
    return this.store.transitionSwap(attempt.id, "Ambiguous", {
      errorClassification: "confirmation_timeout",
      errorMessage: "swap transaction was not resolved before the confirmation deadline",
    });
  }
}
