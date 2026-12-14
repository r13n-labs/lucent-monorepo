import type { FastifyBaseLogger } from "fastify";

import type { AlertManager } from "../../shared/observability/alert-manager.js";
import type { AppConfig } from "../config/types.js";
import type { BotMetrics } from "../observability/metrics.js";
import type { EventSource } from "../ports/event-source.js";
import type { LucentReader } from "../ports/lucent-reader.js";
import type { StateStore } from "../ports/state-store.js";
import { approvedCompatibilityFingerprint } from "../stellar/compatibility.js";
import { BranchWorker } from "./branch-worker.js";
import { LedgerProgress } from "./ledger-progress.js";
import { Reconciler } from "./reconciler.js";

export class LiquidationSupervisor {
  readonly #workers = new Map<string, BranchWorker>();
  readonly #restartTimers = new Map<string, NodeJS.Timeout>();
  readonly #restartAttempts = new Map<string, number>();
  readonly reconciler: Reconciler;
  #stopped = true;

  constructor(
    private readonly config: AppConfig,
    reader: LucentReader,
    eventSource: EventSource,
    store: StateStore,
    private readonly metrics: BotMetrics,
    private readonly alerts: AlertManager,
    private readonly logger: FastifyBaseLogger,
    progress: LedgerProgress = new LedgerProgress(),
  ) {
    this.reconciler = new Reconciler(
      reader,
      store,
      config.runtime.readConcurrency,
      config.runtime.maxTraversalNodes,
      config.runtime.warningRatioBps,
    );
    for (const branch of config.deployment.branches) {
      store.registerBranch(
        branch,
        config.deployment.manifestFingerprint,
        approvedCompatibilityFingerprint(branch),
      );
      this.#workers.set(
        branch.id,
        new BranchWorker(
          branch,
          this.reconciler,
          eventSource,
          store,
          metrics,
          alerts,
          logger,
          config.runtime.pollIntervalMs,
          config.runtime.reconcileIntervalMs,
          config.runtime.eventReplayMaxPages,
          {
            onFailure: (branchId, kind, error) =>
              this.#scheduleRestart(branchId, `${kind}:${error.name}`),
            onHealthy: (branchId) => this.#restartAttempts.delete(branchId),
          },
          progress,
        ),
      );
    }
  }

  async start(): Promise<void> {
    this.#stopped = false;
    await Promise.all(
      [...this.#workers.keys()].map((branchId) => this.#startOrSchedule(branchId, "startup")),
    );
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    for (const timer of this.#restartTimers.values()) clearTimeout(timer);
    this.#restartTimers.clear();
    for (const worker of this.#workers.values()) worker.stop();
    await Promise.all([...this.#workers.values()].map((worker) => worker.waitForIdle()));
  }

  async restartBranch(branchId: string): Promise<boolean> {
    const worker = this.#workers.get(branchId);
    if (!worker) return false;
    const pending = this.#restartTimers.get(branchId);
    if (pending) clearTimeout(pending);
    this.#restartTimers.delete(branchId);
    this.#restartAttempts.delete(branchId);
    this.metrics.recordWorkerRestart(branchId, "operator");
    await this.alerts.notify({
      severity: "warn",
      eventClass: "worker_restart",
      branchId,
      incidentKey: "operator",
      message: "branch worker restart requested by an operator",
    });
    worker.stop();
    await worker.waitForIdle();
    const racedTimer = this.#restartTimers.get(branchId);
    if (racedTimer) clearTimeout(racedTimer);
    this.#restartTimers.delete(branchId);
    try {
      await worker.start();
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.#scheduleRestart(branchId, `operator:${normalized.name}`);
    }
    return true;
  }

  async #startOrSchedule(branchId: string, reason: string): Promise<void> {
    const worker = this.#workers.get(branchId);
    if (!worker || this.#stopped) return;
    try {
      await worker.start();
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.#scheduleRestart(
        branchId,
        reason.includes(":") ? reason : `${reason}:${normalized.name}`,
      );
    }
  }

  #scheduleRestart(branchId: string, reason: string): void {
    if (this.#stopped || this.#restartTimers.has(branchId)) return;
    const worker = this.#workers.get(branchId);
    if (!worker) return;
    worker.stop();
    const attempt = (this.#restartAttempts.get(branchId) ?? 0) + 1;
    this.#restartAttempts.set(branchId, attempt);
    const delayMs = Math.min(
      this.config.runtime.workerRestartMaxMs,
      this.config.runtime.workerRestartBaseMs * 2 ** Math.min(attempt - 1, 20),
    );
    this.logger.warn(
      { branch: branchId, component: "supervisor", reason, attempt, delayMs },
      "branch worker restart scheduled",
    );
    void this.alerts.notify({
      severity: "warn",
      eventClass: "worker_restart",
      branchId,
      incidentKey: reason,
      message: "branch worker restart scheduled",
      fields: { attempt, delayMs, reason },
    });
    const timer = setTimeout(() => {
      this.#restartTimers.delete(branchId);
      this.metrics.recordWorkerRestart(branchId, reason);
      void this.#startOrSchedule(branchId, reason);
    }, delayMs);
    this.#restartTimers.set(branchId, timer);
  }
}
