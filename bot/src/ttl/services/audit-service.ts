import type { AlertManager } from "../../shared/observability/alert-manager.js";
import type { TtlAuditSnapshot } from "../domain/ttl-target.js";
import type { TtlMetrics } from "../observability/metrics.js";
import type { TtlAuditor } from "../ports/ttl-auditor.js";
import type { TtlSnapshotStore } from "../ports/ttl-snapshot-store.js";

export type TtlAuditServiceStatus = {
  running: boolean;
  refreshing: boolean;
  snapshot: TtlAuditSnapshot | null;
  lastSuccessAt: string | null;
  lastError: string | null;
};

type AuditLogger = {
  info(data: unknown, message: string): void;
  warn(data: unknown, message: string): void;
};

export class TtlAuditService {
  #running = false;
  #timer: NodeJS.Timeout | null = null;
  #refresh: Promise<void> | null = null;
  #snapshot: TtlAuditSnapshot | null = null;
  #lastSuccessAt: string | null = null;
  #lastError: string | null = null;
  #alerts: AlertManager | null = null;

  constructor(
    private readonly auditor: TtlAuditor,
    private readonly store: TtlSnapshotStore,
    private readonly intervalMs: number,
    private readonly metrics: TtlMetrics,
    private readonly logger: AuditLogger,
  ) {}

  setAlertManager(alerts: AlertManager): void {
    this.#alerts = alerts;
  }

  status(): TtlAuditServiceStatus {
    return {
      running: this.#running,
      refreshing: this.#refresh !== null,
      snapshot: this.#snapshot,
      lastSuccessAt: this.#lastSuccessAt,
      lastError: this.#lastError,
    };
  }

  async refresh(): Promise<void> {
    if (this.#refresh) return this.#refresh;
    this.#refresh = (async () => {
      try {
        const snapshot = await this.auditor.audit();
        this.store.saveSnapshot(snapshot);
        this.#snapshot = snapshot;
        this.#lastSuccessAt = new Date().toISOString();
        this.#lastError = null;
        this.metrics.recordSnapshot(snapshot);
        await this.#recordAlerts(snapshot);
      } catch (error) {
        this.#lastError = error instanceof Error ? error.message : String(error);
        this.metrics.recordFailure();
        this.logger.warn({ error: this.#lastError }, "TTL audit failed");
        await this.#alerts?.incident({
          severity: "error",
          eventClass: "ttl-audit",
          branchId: null,
          incidentKey: "audit-failure",
          message: "TTL audit failed",
          fields: { error: this.#lastError },
        });
      }
    })();
    try {
      await this.#refresh;
    } finally {
      this.#refresh = null;
    }
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    await this.refresh();
    this.#timer = setInterval(() => void this.refresh(), this.intervalMs);
    this.logger.info({ intervalMs: this.intervalMs }, "TTL auditor started");
  }

  async stop(): Promise<void> {
    this.#running = false;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#refresh;
  }

  async #recordAlerts(snapshot: TtlAuditSnapshot): Promise<void> {
    const inventoryHealthy =
      snapshot.staticInventoryComplete && snapshot.persistentCoverage === "complete";
    await this.#incidentState(
      inventoryHealthy,
      "inventory-incomplete",
      "Lucent TTL inventory coverage is incomplete",
      "Lucent TTL inventory coverage recovered",
      "error",
      { blockerCount: snapshot.blockers.length },
    );
    const warningCount = snapshot.targets.filter(
      (target) => target.state === "warning" || target.state === "renewal",
    ).length;
    await this.#incidentState(
      warningCount === 0,
      "warning-threshold",
      "Lucent entries are approaching their TTL renewal threshold",
      "Lucent entries recovered above the TTL warning threshold",
      "warn",
      { targetCount: warningCount },
    );
    const criticalCount = snapshot.targets.filter((target) => target.state === "critical").length;
    await this.#incidentState(
      criticalCount === 0,
      "critical-threshold",
      "Lucent entries crossed the critical TTL threshold",
      "Lucent entries recovered above the critical TTL threshold",
      "error",
      { targetCount: criticalCount },
    );
    const invalidCount = snapshot.targets.filter(
      (target) => target.state === "missing" || target.state === "incompatible",
    ).length;
    await this.#incidentState(
      invalidCount === 0,
      "missing-or-incompatible",
      "Required Lucent TTL targets are missing or incompatible",
      "All required Lucent TTL targets are present and compatible",
      "error",
      { targetCount: invalidCount },
    );
    await this.#alerts?.recover({
      severity: "info",
      eventClass: "ttl-audit",
      branchId: null,
      incidentKey: "audit-failure",
      message: "TTL auditing recovered",
    });
  }

  async #incidentState(
    healthy: boolean,
    incidentKey: string,
    incidentMessage: string,
    recoveryMessage: string,
    severity: "warn" | "error",
    fields: Record<string, string | number | boolean | null>,
  ): Promise<void> {
    if (healthy) {
      await this.#alerts?.recover({
        severity: "info",
        eventClass: "ttl-inventory",
        branchId: null,
        incidentKey,
        message: recoveryMessage,
        fields,
      });
      return;
    }
    await this.#alerts?.incident({
      severity,
      eventClass: "ttl-inventory",
      branchId: null,
      incidentKey,
      message: incidentMessage,
      fields,
    });
  }
}
