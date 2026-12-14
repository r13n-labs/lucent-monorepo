import type { AlertManager } from "../../shared/observability/alert-manager.js";
import { reportDependency } from "../../shared/observability/dependency-alert.js";
import { PeriodicTask } from "../../shared/services/periodic-task.js";
import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import { throttleReadinessReason } from "../../shared/stellar/rpc-throttle.js";
import type { TtlMetrics } from "../observability/metrics.js";
import type { TtlSigner } from "../ports/ttl-signer.js";

type DependencyLogger = {
  info(data: unknown, message: string): void;
  error(data: unknown, message: string): void;
};

export class TtlDependencyMonitor {
  readonly #task: PeriodicTask;
  #unresolvedSinceMs: number | null = null;

  constructor(
    private readonly options: {
      readRpcPool: Pick<RpcPool, "probeAll">;
      submitRpcPool?: Pick<RpcPool, "probeAll">;
      signer?: TtlSigner;
      signerBalance?: () => Promise<bigint>;
      minimumSignerBalanceStroops?: bigint;
      readRpcQuorum: number;
      intervalMs: number;
      unresolvedAlertAfterMs: number;
      unresolvedAttempts: () => number;
      metrics: TtlMetrics;
      alerts: AlertManager;
      logger: DependencyLogger;
      clock?: () => number;
    },
  ) {
    if (!Number.isInteger(options.intervalMs) || options.intervalMs < 1_000) {
      throw new Error("TTL dependency monitor interval must be at least 1000 ms");
    }
    if (!Number.isInteger(options.readRpcQuorum) || options.readRpcQuorum < 1) {
      throw new Error("TTL dependency monitor read RPC quorum must be positive");
    }
    if (!Number.isInteger(options.unresolvedAlertAfterMs) || options.unresolvedAlertAfterMs < 0) {
      throw new Error("TTL unresolved-attempt alert delay must be non-negative");
    }
    if (Boolean(options.signerBalance) !== (options.minimumSignerBalanceStroops !== undefined)) {
      throw new Error("TTL signer balance probe and minimum must be configured together");
    }
    if (
      options.minimumSignerBalanceStroops !== undefined &&
      options.minimumSignerBalanceStroops < 0n
    ) {
      throw new Error("TTL signer minimum balance must be non-negative");
    }
    this.#task = new PeriodicTask({
      intervalMs: options.intervalMs,
      run: () => this.#runPoll(),
      onError: async (error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.options.logger.error({ error: message }, "TTL dependency poll failed");
        await this.options.alerts.incident({
          severity: "error",
          eventClass: "ttl-dependency",
          branchId: null,
          incidentKey: "monitor-failure",
          message: "TTL dependency monitoring failed",
          fields: { error: message },
        });
      },
      onStart: () =>
        this.options.logger.info(
          { intervalMs: options.intervalMs },
          "TTL dependency monitor started",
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
    const reads = await this.options.readRpcPool.probeAll();
    this.options.metrics.recordRpcStatuses(reads, "read");
    const readQuorumReady =
      reads.filter((status) => status.healthy).length >= this.options.readRpcQuorum;
    this.options.metrics.recordReadRpcQuorumReady(readQuorumReady);
    await this.#record(
      readQuorumReady,
      "read-rpc-quorum",
      "TTL read RPC availability is below the recovery quorum",
      "TTL read RPC quorum recovered",
      {
        healthyEndpoints: reads.filter((status) => status.healthy).length,
        requiredEndpoints: this.options.readRpcQuorum,
      },
    );
    const throttled = throttleReadinessReason(reads);
    await this.#record(
      throttled !== "rpc quota exhausted",
      "rpc-quota-exhausted",
      "The RPC provider reports the plan quota as exhausted; the keeper is not polling",
      "The RPC provider quota is available again",
    );
    await this.#record(
      throttled === null,
      "rpc-rate-limited",
      "The RPC provider is rate limiting the keeper; polling is backing off",
      "The RPC provider stopped rate limiting the keeper",
      undefined,
      "warn",
    );
    if (this.options.submitRpcPool) {
      const submits = await this.options.submitRpcPool.probeAll();
      this.options.metrics.recordRpcStatuses(submits, "submit");
      await this.#record(
        submits.some((status) => status.healthy),
        "submit-rpc",
        "The pinned TTL submit RPC is unavailable",
        "The pinned TTL submit RPC recovered",
      );
    }
    if (this.options.signer) {
      let signerReady = false;
      try {
        await this.options.signer.assertReady();
        signerReady = true;
      } catch {
        signerReady = false;
      }
      this.options.metrics.recordSignerReady(signerReady);
      await this.#record(
        signerReady,
        "signer",
        "The TTL signer is unavailable",
        "The TTL signer recovered",
      );
    }
    if (this.options.signerBalance && this.options.minimumSignerBalanceStroops !== undefined) {
      let balance: bigint | null = null;
      try {
        balance = await this.options.signerBalance();
      } catch {
        balance = null;
      }
      this.options.metrics.recordSignerBalance(balance, this.options.minimumSignerBalanceStroops);
      await this.#record(
        balance !== null && balance >= this.options.minimumSignerBalanceStroops,
        "signer-balance",
        balance === null
          ? "The TTL signer balance could not be verified"
          : "The TTL signer balance is below its configured floor and fee reserve",
        "The TTL signer balance recovered",
        {
          balanceStroops: balance?.toString() ?? null,
          requiredStroops: this.options.minimumSignerBalanceStroops.toString(),
        },
      );
    }
    const unresolved = this.options.unresolvedAttempts();
    this.options.metrics.recordRecoveryRisk(unresolved);
    const now = (this.options.clock ?? Date.now)();
    if (unresolved === 0) this.#unresolvedSinceMs = null;
    else this.#unresolvedSinceMs ??= now;
    const alertUnresolved =
      unresolved > 0 &&
      now - (this.#unresolvedSinceMs ?? now) >= this.options.unresolvedAlertAfterMs;
    await this.#record(
      !alertUnresolved,
      "unresolved-attempt",
      "A TTL transaction requires durable recovery",
      "All TTL transaction attempts reached a terminal state",
      { unresolvedAttempts: unresolved },
      "warn",
    );
    await this.options.alerts.recover({
      severity: "info",
      eventClass: "ttl-dependency",
      branchId: null,
      incidentKey: "monitor-failure",
      message: "TTL dependency monitoring recovered",
    });
  }

  async #record(
    healthy: boolean,
    incidentKey: string,
    incidentMessage: string,
    recoveryMessage: string,
    fields?: Record<string, string | number | boolean | null>,
    severity: "warn" | "error" = "error",
  ): Promise<void> {
    await reportDependency(this.options.alerts, {
      healthy,
      incidentKey,
      incidentMessage,
      recoveryMessage,
      severity,
      eventClass: "ttl-dependency",
      ...(fields ? { fields } : {}),
    });
  }
}
