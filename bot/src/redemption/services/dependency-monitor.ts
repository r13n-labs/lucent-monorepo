import type { AlertManager } from "../../shared/observability/alert-manager.js";
import { reportDependency } from "../../shared/observability/dependency-alert.js";
import { PeriodicTask } from "../../shared/services/periodic-task.js";
import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import { throttleReadinessReason } from "../../shared/stellar/rpc-throttle.js";
import type { RedemptionMetrics } from "../observability/metrics.js";
import type { Ed25519Signer } from "../ports/ed25519-signer.js";

type DependencyLogger = {
  info(data: unknown, message: string): void;
  error(data: unknown, message: string): void;
};

type DependencyRisk = {
  unresolvedRecords: number;
  exposureLatched: boolean;
};

export type RedemptionDependencyMonitorOptions = {
  readRpcPool: Pick<RpcPool, "probeAll" | "statuses">;
  submitRpcPool?: Pick<RpcPool, "probeAll" | "statuses">;
  signer?: Ed25519Signer;
  metrics: RedemptionMetrics;
  alerts: AlertManager;
  intervalMs: number;
  readRpcQuorum?: number;
  unresolvedAlertAfterMs?: number;
  recoveryRisk: () => DependencyRisk;
  logger: DependencyLogger;
  clock?: () => number;
};

export class RedemptionDependencyMonitor {
  readonly #task: PeriodicTask;
  #unresolvedSinceMs: number | null = null;

  constructor(private readonly options: RedemptionDependencyMonitorOptions) {
    if (!Number.isInteger(options.intervalMs) || options.intervalMs < 1_000) {
      throw new Error("dependency monitor interval must be at least 1000 ms");
    }
    if (
      options.unresolvedAlertAfterMs !== undefined &&
      (!Number.isInteger(options.unresolvedAlertAfterMs) || options.unresolvedAlertAfterMs < 0)
    ) {
      throw new Error("unresolved recovery alert delay must be a non-negative integer");
    }
    this.#task = new PeriodicTask({
      intervalMs: options.intervalMs,
      run: () => this.#runPoll(),
      onError: async (error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.options.logger.error({ error: message }, "redemption dependency poll failed");
        await this.options.alerts.incident({
          severity: "error",
          eventClass: "redemption-dependency",
          branchId: null,
          incidentKey: "dependency-monitor-failure",
          message: "The redemption dependency monitor failed",
          fields: { error: message },
        });
      },
      onStart: () =>
        this.options.logger.info(
          { intervalMs: options.intervalMs },
          "redemption dependency monitor started",
        ),
    });
  }

  start(): Promise<void> {
    return this.#task.start();
  }
  stop(): Promise<void> {
    return this.#task.stop();
  }
  poll(): Promise<void> {
    return this.#task.poll();
  }

  async #runPoll(): Promise<void> {
    const readStatuses = await this.options.readRpcPool.probeAll();
    this.options.metrics.recordRpcStatuses(readStatuses, "read");
    const readRpcQuorum = this.options.readRpcQuorum ?? 1;
    await this.#recordDependency(
      readStatuses.filter((status) => status.healthy).length >= readRpcQuorum,
      "read-rpc-unavailable",
      "Redemption read RPC availability is below the resolution quorum",
      "Redemption read RPC quorum availability recovered",
      "error",
      {
        healthyEndpoints: readStatuses.filter((status) => status.healthy).length,
        requiredEndpoints: readRpcQuorum,
      },
    );

    const throttled = throttleReadinessReason(readStatuses);
    await this.#recordDependency(
      throttled !== "rpc quota exhausted",
      "rpc-quota-exhausted",
      "The RPC provider reports the plan quota as exhausted; the keeper is not polling",
      "The RPC provider quota is available again",
    );
    await this.#recordDependency(
      throttled === null,
      "rpc-rate-limited",
      "The RPC provider is rate limiting the keeper; polling is backing off",
      "The RPC provider stopped rate limiting the keeper",
      "warn",
    );

    if (this.options.submitRpcPool) {
      const submitStatuses = await this.options.submitRpcPool.probeAll();
      this.options.metrics.recordRpcStatuses(submitStatuses, "submit");
      await this.#recordDependency(
        submitStatuses.some((status) => status.healthy),
        "submit-rpc-unavailable",
        "The pinned redemption submit RPC is unavailable",
        "Redemption submit RPC availability recovered",
      );
    }

    if (this.options.signer) {
      let ready = false;
      try {
        await this.options.signer.assertReady();
        ready = true;
      } catch {
        ready = false;
      }
      this.options.metrics.recordSignerReady(ready);
      await this.#recordDependency(
        ready,
        "signer-unavailable",
        "The redemption signer is unavailable",
        "Redemption signer availability recovered",
      );
    }

    const risk = this.options.recoveryRisk();
    this.options.metrics.recordRecoveryRisk(risk.unresolvedRecords, risk.exposureLatched);
    await this.#recordUnresolvedRisk(risk.unresolvedRecords);
    await this.#recordDependency(
      !risk.exposureLatched,
      "inventory-exposure",
      "A redemption cycle has unresolved inventory exposure",
      "Redemption cycle inventory exposure was verifiably released",
    );
    await this.options.alerts.recover({
      severity: "info",
      eventClass: "redemption-dependency",
      branchId: null,
      incidentKey: "dependency-monitor-failure",
      message: "Redemption dependency monitoring recovered",
    });
  }

  async #recordUnresolvedRisk(unresolvedRecords: number): Promise<void> {
    if (unresolvedRecords === 0) {
      this.#unresolvedSinceMs = null;
      await this.#recordDependency(
        true,
        "unresolved-recovery-records",
        "Redemption transaction records require durable recovery",
        "All redemption transaction records reached a terminal state",
        "warn",
        { unresolvedRecords },
      );
      return;
    }
    const now = (this.options.clock ?? Date.now)();
    this.#unresolvedSinceMs ??= now;
    if (now - this.#unresolvedSinceMs < (this.options.unresolvedAlertAfterMs ?? 0)) return;
    await this.#recordDependency(
      false,
      "unresolved-recovery-records",
      "Redemption transaction records require durable recovery",
      "All redemption transaction records reached a terminal state",
      "warn",
      { unresolvedRecords },
    );
  }

  async #recordDependency(
    healthy: boolean,
    incidentKey: string,
    incidentMessage: string,
    recoveryMessage: string,
    severity: "warn" | "error" = "error",
    fields?: Record<string, string | number | boolean | null>,
  ): Promise<void> {
    await reportDependency(this.options.alerts, {
      healthy,
      incidentKey,
      incidentMessage,
      recoveryMessage,
      severity,
      eventClass: "redemption-dependency",
      ...(fields ? { fields } : {}),
    });
  }
}
