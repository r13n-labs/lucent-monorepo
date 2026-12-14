import { setTimeout as delay } from "node:timers/promises";

import { isRpcAvailabilityError, rpcThrottleWaitMs } from "../../shared/stellar/rpc-failure.js";
import { RpcUnavailableError } from "../../shared/stellar/transaction-resolution.js";
import { RedemptionResourceError, withRedemptionBatch } from "../domain/batching.js";
import { StaleQuoteError } from "../domain/sizing.js";
import type { AtomicExecutor } from "../stellar/atomic-executor.js";
import { AtomicDeadlineTooCloseError, AtomicSimulationError } from "../stellar/atomic-executor.js";
import type { AtomicAttempt, AtomicStore } from "../storage/atomic-store.js";
import { type RedemptionCyclePlanner, RedemptionCyclePolicyError } from "./cycle-planner.js";

type Executor = Pick<
  AtomicExecutor,
  "verify" | "read" | "prepare" | "signAndPersist" | "submit" | "reconcile"
>;
type Planner = Pick<RedemptionCyclePlanner, "plan" | "latestSizingDecision">;
export type AtomicWorkerOptions = {
  contractId: string;
  submitEnabled: boolean;
  reconcileOnly: boolean;
  watch: boolean;
  pollIntervalMs: number;
  policyRetryMs: number;
  cooldownMs: number;
  confirmationPollMs: number;
  maximumTransientFailures?: number;
};
export type AtomicWorkerHooks = {
  verifyProtocol(): Promise<void>;
  onEvent(event: string, data: unknown): void;
  onSimulation(
    prepared: Awaited<ReturnType<AtomicExecutor["prepare"]>>,
    plan: Awaited<ReturnType<Planner["plan"]>>["plan"],
  ): void;
  onTerminal(attempt: AtomicAttempt, state: string): void;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
  now?(): number;
};

// Retry availability failures, not integrity, authorization, deployment or journal errors.
export function isTransientAtomicError(error: unknown): boolean {
  if (
    error instanceof AtomicSimulationError ||
    error instanceof AtomicDeadlineTooCloseError ||
    error instanceof RedemptionResourceError ||
    error instanceof StaleQuoteError ||
    error instanceof RpcUnavailableError ||
    isRpcAvailabilityError(error)
  )
    return true;
  if (error instanceof AggregateError)
    return error.errors.length > 0 && error.errors.every(isTransientAtomicError);
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string }).code;
  const status = (error as Error & { response?: { status?: number } }).response?.status;
  return (
    ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ECONNABORTED", "ENOTFOUND", "EAI_AGAIN"].includes(
      code ?? "",
    ) ||
    status === 429 ||
    (status !== undefined && status >= 500) ||
    /fetch failed|request timed out|network error|timeout of \d+ms exceeded/i.test(error.message)
  );
}

/** Serial state machine: reconcile an existing envelope before evaluating another opportunity. */
export class AtomicRedemptionWorker {
  private readonly now: () => number;
  constructor(
    private readonly executor: Executor,
    private readonly planner: Planner,
    private readonly store: AtomicStore,
    private readonly options: AtomicWorkerOptions,
    private readonly hooks: AtomicWorkerHooks,
  ) {
    this.now = hooks.now ?? Date.now;
  }
  private async sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    if (this.hooks.sleep) return this.hooks.sleep(ms, signal);
    try {
      await delay(ms, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  async run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      let waitMs = this.options.pollIntervalMs;
      try {
        waitMs = await this.tick(signal);
        failures = 0;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof RedemptionCyclePolicyError) {
          failures = 0;
          this.hooks.onEvent("atomic_no_trade", {
            blockers: error.blockers,
            sizing: this.planner.latestSizingDecision,
          });
          waitMs = this.options.policyRetryMs;
        } else if (this.options.watch && rpcThrottleWaitMs(error, this.now(), 0) !== null) {
          // The provider is throttling, or the transport's own back-off gate refused the request
          // without sending it. Neither is a failed attempt, so it does not spend the retry
          // budget; wait for the gate to reopen. The journal is untouched and nothing is
          // resubmitted: the saved envelope is resolved by the same status lookup afterwards.
          waitMs = Math.max(
            rpcThrottleWaitMs(error, this.now(), this.options.pollIntervalMs) ?? 0,
            this.options.pollIntervalMs,
          );
          this.hooks.onEvent("atomic_throttled", {
            retryInMs: waitMs,
            pendingHash: this.store.pending()?.hash ?? null,
            reason: error instanceof Error ? error.message : String(error),
          });
        } else if (this.options.watch && isTransientAtomicError(error)) {
          failures += 1;
          if (failures >= (this.options.maximumTransientFailures ?? 6))
            throw new Error(
              `atomic retry limit reached; journal preserved for restart: ${error instanceof Error ? error.message : String(error)}`,
              {
                cause: error,
              },
            );
          waitMs = Math.min(60000, this.options.pollIntervalMs * 2 ** (failures - 1));
          this.hooks.onEvent("atomic_retry", {
            attempt: failures,
            retryInMs: waitMs,
            pendingHash: this.store.pending()?.hash ?? null,
            reason: error instanceof Error ? error.message : String(error),
          });
        } else throw error;
      }
      if (!this.options.watch || this.options.reconcileOnly || signal.aborted) return;
      await this.sleep(waitMs, signal);
    }
  }

  private async tick(signal: AbortSignal): Promise<number> {
    const pending = this.store.pending();
    if (pending) {
      await this.settle(pending, signal);
      return this.options.pollIntervalMs;
    }
    if (this.options.reconcileOnly) {
      this.hooks.onEvent("atomic_no_pending", {});
      return 0;
    }
    const last = this.store.lastConfirmedAt();
    if (last && this.now() - Date.parse(last) < this.options.cooldownMs) {
      const remaining = Date.parse(last) + this.options.cooldownMs - this.now();
      this.hooks.onEvent("atomic_cooldown", {
        until: new Date(Date.parse(last) + this.options.cooldownMs).toISOString(),
      });
      return Math.min(remaining, 60000);
    }
    await this.executor.verify();
    if ((await this.executor.read(this.options.contractId, "paused")) !== false) {
      this.hooks.onEvent("atomic_paused", { contract: this.options.contractId });
      return this.options.policyRetryMs;
    }
    await this.hooks.verifyProtocol();
    if (signal.aborted) return 0;
    const initial = await this.planner.plan();
    const requestedIterations = initial.plan.maxIterations ?? 1;
    const { decision, prepared } = await withRedemptionBatch(
      requestedIterations,
      async (iterations) => {
        signal.throwIfAborted();
        const decision =
          iterations === requestedIterations ? initial : await this.planner.plan(iterations);
        this.hooks.onEvent("atomic_sizing", this.planner.latestSizingDecision);
        if (!decision.ready)
          throw new RedemptionCyclePolicyError("atomic plan blocked", decision.blockers);
        signal.throwIfAborted();
        return { decision, prepared: await this.executor.prepare(decision.plan) };
      },
    );
    this.hooks.onSimulation(prepared, decision.plan);
    if (this.options.submitEnabled && !signal.aborted) {
      const attempt = await this.executor.signAndPersist(prepared, decision.plan, this.store);
      this.hooks.onEvent("atomic_signed", { transactionHash: attempt.hash, nonce: attempt.nonce });
      if (!signal.aborted) await this.settle(attempt, signal);
    }
    return this.options.pollIntervalMs;
  }

  private async settle(attempt: AtomicAttempt, signal: AbortSignal): Promise<void> {
    let maySubmit = this.options.submitEnabled && !this.options.reconcileOnly;
    while (!signal.aborted) {
      const status = await this.executor.reconcile(attempt, this.store);
      if (status !== "pending") {
        this.hooks.onTerminal(attempt, status);
        if (status === "failed")
          throw new Error(
            `atomic transaction ${attempt.hash} failed on chain; inspect evidence before restarting`,
          );
        return;
      }
      if (this.options.reconcileOnly || !this.options.submitEnabled) {
        this.hooks.onEvent("atomic_pending", { transactionHash: attempt.hash });
        return;
      }
      if (signal.aborted) return;
      if (this.now() > (Number(attempt.maxTime) + 30) * 1000)
        throw new Error(
          "atomic receipt remains pending; reconcile the saved journal before another cycle",
        );
      if (maySubmit && this.now() < Number(attempt.maxTime) * 1000) {
        await this.executor.verify();
        if ((await this.executor.read(this.options.contractId, "paused")) !== false) {
          this.hooks.onEvent("atomic_paused", {
            contract: this.options.contractId,
            pendingHash: attempt.hash,
          });
          return;
        }
        if (signal.aborted) return;
        if (this.now() >= Number(attempt.maxTime) * 1000) continue;
        const submitted = await this.executor.submit(attempt);
        this.hooks.onEvent("atomic_submitted", {
          transactionHash: attempt.hash,
          status: submitted,
        });
        // Backpressure retries the same envelope, never another nonce or signature.
        maySubmit = submitted === "TRY_AGAIN_LATER";
      }
      await this.sleep(
        maySubmit
          ? Math.max(2000, this.options.confirmationPollMs)
          : this.options.confirmationPollMs,
        signal,
      );
    }
  }
}
