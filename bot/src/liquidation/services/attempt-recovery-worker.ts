import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { FastifyBaseLogger } from "fastify";

import { networkFingerprint } from "../../shared/domain/network-identity.js";
import type { AlertManager } from "../../shared/observability/alert-manager.js";
import type { NormalizedDeployment } from "../config/types.js";
import type { LiquidationAttempt } from "../domain/liquidation-attempt.js";
import type { BotMetrics } from "../observability/metrics.js";
import type { LiquidationExecutor, TransactionResolution } from "../ports/liquidation-executor.js";
import type { SignerLease, StateStore } from "../ports/state-store.js";
import { finalizeLiquidationAttempt, releaseLiquidationLease } from "./attempt-finalizer.js";
import type { ExecutionStatus, ExecutionStatusProvider } from "./liquidation-worker.js";
import type { Reconciler } from "./reconciler.js";

export class AttemptRecoveryWorker implements ExecutionStatusProvider {
  readonly #instanceId = randomUUID();
  readonly #networkFingerprint: string;
  readonly #leases = new Map<string, SignerLease>();
  #timer: NodeJS.Timeout | null = null;
  #running = false;
  #stopped = true;
  #reason: string | null = null;

  constructor(
    private readonly deployment: NormalizedDeployment,
    private readonly executor: LiquidationExecutor,
    private readonly reconciler: Reconciler,
    private readonly store: StateStore,
    private readonly metrics: BotMetrics,
    private readonly logger: FastifyBaseLogger,
    private readonly leaseSeconds: number,
    private readonly pollIntervalMs: number,
    private readonly alerts?: AlertManager,
  ) {
    this.#networkFingerprint = networkFingerprint(deployment.networkPassphrase);
  }

  async start(): Promise<void> {
    this.#stopped = false;
    await this.#run();
    this.#timer = setInterval(() => void this.#run(), this.pollIntervalMs);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    while (this.#running) await delay(25);
    for (const lease of this.#leases.values()) {
      try {
        releaseLiquidationLease(this.store, lease);
      } catch (error) {
        this.logger.warn(
          {
            component: "attempt-recovery",
            error: error instanceof Error ? error.message : String(error),
          },
          "could not release recovery lease during shutdown",
        );
      }
    }
    this.#leases.clear();
  }

  status(): ExecutionStatus {
    const unresolvedAttempts = this.store.listActiveLiquidationAttempts().length;
    return {
      enabled: false,
      ready: unresolvedAttempts === 0 && this.#reason === null,
      leaseHeld: this.#leases.size > 0,
      signerBalance: null,
      unresolvedAttempts,
      reason:
        this.#reason ??
        (unresolvedAttempts > 0 ? "recovering an unresolved liquidation attempt" : null),
    };
  }

  async #run(): Promise<void> {
    if (this.#stopped || this.#running) return;
    this.#running = true;
    try {
      this.#reason = null;
      const attempts = this.store.listActiveLiquidationAttempts();
      this.metrics.recordUnresolved(attempts.length > 0);
      for (const attempt of attempts) {
        if (attempt.networkFingerprint !== this.#networkFingerprint) {
          this.#reason = "an unresolved attempt belongs to a different Stellar network";
          continue;
        }
        try {
          await this.#recover(attempt);
        } catch (error) {
          this.#reason = error instanceof Error ? error.message : String(error);
          this.logger.error(
            { component: "attempt-recovery", attemptId: attempt.id, error: this.#reason },
            "unresolved liquidation recovery failed",
          );
        }
      }
    } catch (error) {
      this.#reason = error instanceof Error ? error.message : String(error);
      this.logger.error(
        { component: "attempt-recovery", error: this.#reason },
        "unresolved liquidation recovery failed",
      );
    } finally {
      this.#running = false;
    }
  }

  async #recover(attempt: LiquidationAttempt): Promise<void> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.leaseSeconds * 1_000).toISOString();
    const lease = this.store.acquireSignerLease({
      networkFingerprint: attempt.networkFingerprint,
      sourceAccount: attempt.sourceAccount,
      instanceId: this.#instanceId,
      now: now.toISOString(),
      expiresAt,
    });
    if (!lease) {
      this.#reason = "the unresolved attempt's signer lease is held by another instance";
      return;
    }
    const bound = this.store.bindSignerLease(lease, attempt.id);
    this.#leases.set(attempt.sourceAccount, bound);

    if (["Queued", "Simulating", "Simulated"].includes(attempt.state)) {
      this.store.transitionLiquidationAttempt(attempt.id, "Abandoned", {
        errorClassification: "restart_before_signing",
        errorMessage: "unsigned attempt was safely abandoned during monitor-only recovery",
      });
      this.#finishLease(bound);
      return;
    }

    const resolution = await this.executor.resolveOnce(attempt);
    if (resolution.status === "pending") return;
    this.#finalize(attempt, resolution);
    const branch = this.deployment.branches.find((candidate) => candidate.id === attempt.branchId);
    if (branch && ["confirmed", "failed", "expired-unobserved"].includes(resolution.status)) {
      const report = await this.reconciler.reconcile(branch);
      this.metrics.recordReconciliation(report);
    }
  }

  #finalize(attempt: LiquidationAttempt, resolution: TransactionResolution): void {
    const lease = this.#leases.get(attempt.sourceAccount);
    if (!lease) throw new Error("recovery signer lease was lost");
    finalizeLiquidationAttempt(attempt, resolution, {
      store: this.store,
      metrics: this.metrics,
      logger: this.logger,
      ...(this.alerts ? { alerts: this.alerts } : {}),
      finishLease: () => this.#finishLease(lease),
    });
  }

  #finishLease(lease: SignerLease): void {
    const cleared = this.store.bindSignerLease(lease, null);
    this.store.releaseSignerLease(cleared);
    this.#leases.delete(lease.sourceAccount);
    this.metrics.recordUnresolved(this.store.listActiveLiquidationAttempts().length > 0);
  }
}
