import type { FastifyBaseLogger } from "fastify";

import { describeFailure } from "../stellar/failure-description.js";
import type { AlertSink, OperationalAlert } from "./alert-sink.js";

export type AlertDispatchResult = "sent" | "suppressed" | "failed";

export class NullAlertSink implements AlertSink {
  async send(_alert: OperationalAlert): Promise<void> {}
}

export class CompositeAlertSink implements AlertSink {
  constructor(private readonly sinks: readonly AlertSink[]) {}

  async send(alert: OperationalAlert): Promise<void> {
    const results = await Promise.allSettled(this.sinks.map((sink) => sink.send(alert)));
    const failures = results
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map((result) => result.reason);
    if (failures.length > 0) throw new AggregateError(failures, "optional alert transports failed");
  }
}

export class AlertManager {
  readonly #lastSent = new Map<string, number>();
  readonly #openIncidents = new Set<string>();

  constructor(
    private readonly sink: AlertSink,
    private readonly logger: FastifyBaseLogger,
    private readonly cooldownMs: number,
    private readonly clock: () => number = Date.now,
  ) {}

  async notify(alert: OperationalAlert): Promise<boolean> {
    return (await this.dispatch(alert)) === "sent";
  }

  async dispatch(alert: OperationalAlert): Promise<AlertDispatchResult> {
    const key = this.#key(alert);
    const now = this.clock();
    const previous = this.#lastSent.get(key);
    if (previous !== undefined && now - previous < this.cooldownMs) return "suppressed";
    this.#log(alert);
    if (!(await this.#safeSend(alert))) return "failed";
    this.#lastSent.set(key, now);
    return "sent";
  }

  async incident(alert: OperationalAlert): Promise<boolean> {
    const key = this.#key(alert);
    this.#openIncidents.add(key);
    return this.notify(alert);
  }

  async recover(input: Omit<OperationalAlert, "recovery">): Promise<boolean> {
    const key = this.#key(input);
    if (!this.#openIncidents.has(key)) return false;
    const recovery = { ...input, severity: "info" as const, recovery: true };
    this.#lastSent.delete(key);
    const result = await this.dispatch(recovery);
    if (result !== "failed") {
      this.#openIncidents.delete(key);
      this.#lastSent.delete(key);
    }
    return result === "sent";
  }

  async #safeSend(alert: OperationalAlert): Promise<boolean> {
    try {
      await this.sink.send(alert);
      return true;
    } catch (error) {
      this.logger.warn(
        {
          component: "alert-transport",
          error: describeFailure(error),
        },
        "optional alert transport failed",
      );
      return false;
    }
  }

  #key(alert: Pick<OperationalAlert, "eventClass" | "branchId" | "incidentKey">): string {
    return `${alert.eventClass}:${alert.branchId ?? "global"}:${alert.incidentKey}`;
  }

  #log(alert: OperationalAlert): void {
    const method =
      alert.severity === "error" ? "error" : alert.severity === "warn" ? "warn" : "info";
    this.logger[method](
      {
        branch: alert.branchId,
        component: "alert-manager",
        eventClass: alert.eventClass,
        incidentKey: alert.incidentKey,
        recovery: alert.recovery ?? false,
        ...alert.fields,
      },
      alert.message,
    );
  }
}
