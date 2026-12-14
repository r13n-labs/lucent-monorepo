import { Counter, Gauge, type Registry } from "prom-client";

import type {
  LensCrossCheckOutcome,
  LensFallbackReason,
  LensObserver,
  LensReadOutcome,
} from "../stellar/lens/lens-guard.js";

/**
 * Prometheus view of the lens guard. Labels are closed sets (`service`, an outcome or a reason);
 * nothing from a contract, URL or error message becomes a label value.
 */
export class LensMetrics implements LensObserver {
  readonly #reads: Counter;
  readonly #crossChecks: Counter;
  readonly #fallbacks: Counter;
  readonly #active: Gauge;
  readonly #configured: Gauge;

  constructor(
    registry: Registry,
    private readonly service: string,
    prefix: string,
  ) {
    this.#reads = new Counter({
      name: `${prefix}_reads_total`,
      help: "Monitoring reads by how they were produced: lens, direct, or fallback (a lens fault)",
      labelNames: ["service", "outcome"],
      registers: [registry],
    });
    this.#crossChecks = new Counter({
      name: `${prefix}_cross_checks_total`,
      help: "Comparisons of the lens view with the individual reads, by outcome",
      labelNames: ["service", "outcome"],
      registers: [registry],
    });
    this.#fallbacks = new Counter({
      name: `${prefix}_fallbacks_total`,
      help: "Times the keeper stopped trusting the lens for a read, by reason",
      labelNames: ["service", "reason"],
      registers: [registry],
    });
    this.#active = new Gauge({
      name: `${prefix}_active`,
      help: "1 while monitoring reads go through the verified, cross-checked lens",
      labelNames: ["service"],
      registers: [registry],
    });
    this.#configured = new Gauge({
      name: `${prefix}_configured`,
      help: "1 when a lens contract is configured for this keeper",
      labelNames: ["service"],
      registers: [registry],
    });
    this.#configured.set({ service }, 0);
    this.#active.set({ service }, 0);
  }

  /** Marks the lens as configured, so dashboards can tell "off" from "configured but fell back". */
  recordConfigured(configured: boolean): void {
    this.#configured.set({ service: this.service }, configured ? 1 : 0);
  }

  read(outcome: LensReadOutcome): void {
    this.#reads.inc({ service: this.service, outcome });
  }

  crossCheck(outcome: LensCrossCheckOutcome): void {
    this.#crossChecks.inc({ service: this.service, outcome });
  }

  fallback(reason: LensFallbackReason): void {
    this.#fallbacks.inc({ service: this.service, reason });
  }

  active(active: boolean): void {
    this.#active.set({ service: this.service }, active ? 1 : 0);
  }
}
