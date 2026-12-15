import { setTimeout as delay } from "node:timers/promises";

import type { FastifyBaseLogger } from "fastify";

import type { AlertManager } from "../../shared/observability/alert-manager.js";
import type { NormalizedBranch } from "../config/types.js";
import { type ProtocolEvent, combineEventImpacts } from "../domain/protocol-event.js";
import type { BotMetrics } from "../observability/metrics.js";
import { EventCursorGapError, type EventQuery, type EventSource } from "../ports/event-source.js";
import type { PendingAlertInput, StateStore } from "../ports/state-store.js";
import { LEDGER_INTERVAL_MS, LedgerProgress } from "./ledger-progress.js";
import type { Reconciler, ReconciliationReport } from "./reconciler.js";

type RunKind = "startup" | "events" | "policy" | "full";

type DrainedEvents = {
  events: ProtocolEvent[];
  cursor: string;
  checkpointLedger: bigint;
  latestLedger: bigint;
  fullPage: boolean;
};

export type BranchWorkerCallbacks = {
  onFailure?: (branchId: string, kind: RunKind, error: Error) => void;
  onHealthy?: (branchId: string) => void;
};

function eventSeverity(event: ProtocolEvent): "info" | "warn" | "error" {
  if (
    (event.family === "upgrade" && event.action === "execute") ||
    (event.family === "price_feed" && /failure/.test(event.action)) ||
    (event.family === "branch" && /shutdown|price_feed_failure/.test(event.action))
  ) {
    return "error";
  }
  if (
    [
      "risk",
      "liquidation",
      "redemption",
      "minting",
      "roles",
      "registry",
      "upgrade",
      "stability-pool",
    ].includes(event.family)
  ) {
    return "warn";
  }
  return "info";
}

export class BranchWorker {
  #pollTimer: NodeJS.Timeout | null = null;
  #reconcileTimer: NodeJS.Timeout | null = null;
  #pendingScheduledRun: "events" | "full" | null = null;
  #running = false;
  #stopped = true;
  #lastFailureMessage: string | null = null;
  #lastFailureLogAt = 0;
  /** When this worker last stored a policy it read itself; 0 before the first. */
  #lastPolicyAt = 0;
  /** The previous event tip, to notice an endpoint that goes backwards. */
  #lastEventTip: bigint | null = null;

  constructor(
    private readonly branch: NormalizedBranch,
    private readonly reconciler: Reconciler,
    private readonly eventSource: EventSource,
    private readonly store: StateStore,
    private readonly metrics: BotMetrics,
    private readonly alerts: AlertManager,
    private readonly logger: FastifyBaseLogger,
    private readonly pollIntervalMs: number,
    private readonly reconcileIntervalMs: number,
    private readonly replayMaxPages: number,
    private readonly callbacks: BranchWorkerCallbacks = {},
    private readonly progress: LedgerProgress = new LedgerProgress(),
  ) {}

  async start(): Promise<void> {
    this.stop();
    this.#stopped = false;
    try {
      await this.#runExclusive("startup", () => this.#synchronize(false, false));
    } catch (error) {
      this.#stopped = true;
      throw error;
    }
    this.#pollTimer = setInterval(() => void this.#scheduled("events"), this.pollIntervalMs);
    this.#reconcileTimer = setInterval(
      () => void this.#scheduled("full"),
      this.reconcileIntervalMs,
    );
  }

  stop(): void {
    this.#stopped = true;
    if (this.#pollTimer) clearInterval(this.#pollTimer);
    if (this.#reconcileTimer) clearInterval(this.#reconcileTimer);
    this.#pollTimer = null;
    this.#reconcileTimer = null;
    this.#pendingScheduledRun = null;
  }

  async waitForIdle(): Promise<void> {
    while (this.#running) await delay(10);
  }

  async pollNow(): Promise<void> {
    await this.#runExclusive("events", () => this.#pollEvents().then(() => undefined));
  }

  /** One scheduled event-cycle: drain events, then refresh the policy if a ledger has closed. */
  async eventCycleNow(): Promise<void> {
    await this.#runExclusive("events", () => this.#eventCycle());
  }

  async refreshPolicyNow(): Promise<void> {
    await this.#runExclusive("policy", () => this.#refreshPolicy());
  }

  #candidateStates(): Map<number, boolean> {
    return new Map(
      this.store.listTroves(this.branch.id).map((trove) => [trove.id, trove.liquidatable]),
    );
  }

  async #refreshPolicy(): Promise<void> {
    const before = this.#candidateStates();
    const result = await this.reconciler.refreshPolicy(this.branch);
    this.#onSuccess(result);
    await this.#publishCandidateChanges(before, result);
  }

  /**
   * The 5 s tick. Branch state is a pure function of the ledger, so the policy refresh (about a
   * dozen contract reads) is skipped only when everything says no ledger has closed since the
   * stored policy was read:
   *
   * - the event RPC's tip is not ahead of the stored policy ledger, and has not gone backwards;
   * - an independent `getHealth` (a few hundred bytes) is not ahead of it either, because a
   *   `getEvents` tip can stall on empty successful pages while contract reads already see newer
   *   ledgers; and
   * - the stored policy is younger than one ledger interval, so a stalled source can hide a price
   *   change for at most that long.
   *
   * Any doubt (a failed `getHealth`, a regressing tip) refreshes. The usual case, a tip that
   * advances every ledger, needs no extra request. The execution path never relies on this state:
   * it re-reads policy and troves before signing.
   */
  async #eventCycle(): Promise<void> {
    const observedLedger = await this.#pollEvents();
    if (observedLedger !== null) {
      const regressed = this.#lastEventTip !== null && observedLedger < this.#lastEventTip;
      this.#lastEventTip = observedLedger;
      this.progress.observe(this.branch.id, observedLedger);
      const stored = this.store.getBranchState(this.branch.id)?.latestLedger ?? null;
      if (
        stored !== null &&
        !regressed &&
        observedLedger <= stored &&
        Date.now() - this.#lastPolicyAt < LEDGER_INTERVAL_MS &&
        (await this.#independentLedgerIsNotAhead(stored))
      ) {
        return;
      }
    }
    await this.#refreshPolicy();
  }

  async #independentLedgerIsNotAhead(stored: bigint): Promise<boolean> {
    try {
      const ledger = await this.eventSource.latestLedger();
      this.progress.observe(this.branch.id, ledger);
      return ledger <= stored;
    } catch {
      return false;
    }
  }

  async #scheduled(kind: "events" | "full"): Promise<void> {
    if (this.#stopped) return;
    if (this.#running) {
      if (kind === "full" || this.#pendingScheduledRun === null) this.#pendingScheduledRun = kind;
      return;
    }
    let next: "events" | "full" | null = kind;
    while (next && !this.#stopped) {
      const current = next;
      this.#pendingScheduledRun = null;
      try {
        await this.#runExclusive(current, () =>
          current === "events" ? this.#eventCycle() : this.#synchronize(false, true),
        );
      } catch (error) {
        const normalized = error instanceof Error ? error : new Error(String(error));
        this.callbacks.onFailure?.(this.branch.id, current, normalized);
      }
      next = this.#pendingScheduledRun;
    }
  }

  async #runExclusive(kind: RunKind, operation: () => Promise<void>): Promise<void> {
    if (this.#running) throw new Error(`branch worker is already running during ${kind}`);
    if (this.#stopped) throw new Error("branch worker is stopped");
    this.#running = true;
    try {
      await operation();
      this.callbacks.onHealthy?.(this.branch.id);
      if (this.#lastFailureMessage !== null) {
        await this.alerts.recover({
          severity: "info",
          eventClass: "branch_worker",
          branchId: this.branch.id,
          incidentKey: "worker",
          message: "branch worker recovered",
        });
        this.#lastFailureMessage = null;
        this.#lastFailureLogAt = 0;
      }
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.#recordFailure(kind, normalized);
      throw normalized;
    } finally {
      this.#running = false;
    }
  }

  #recordFailure(kind: RunKind, error: Error): void {
    this.store.saveFailure(this.branch.id, error.message);
    this.metrics.recordFailure(
      this.branch.id,
      kind === "events" ? "event" : kind === "policy" ? "policy" : "full",
    );
    const now = Date.now();
    if (error.message !== this.#lastFailureMessage || now - this.#lastFailureLogAt >= 60_000) {
      this.logger.error(
        { branch: this.branch.id, component: "branch-worker", kind, error: error.message },
        "branch worker operation failed",
      );
      this.#lastFailureMessage = error.message;
      this.#lastFailureLogAt = now;
    }
    void this.alerts.incident({
      severity: "error",
      eventClass: "branch_worker",
      branchId: this.branch.id,
      incidentKey: "worker",
      message: "branch worker operation failed",
      fields: { kind, error: error.message },
    });
  }

  async #synchronize(forceFresh: boolean, notifyCandidateChanges: boolean): Promise<void> {
    const before = this.#candidateStates();
    this.store.setBranchReady(this.branch.id, false);
    this.metrics.recordBranchReady(this.branch.id, false);
    let state = this.store.getBranchState(this.branch.id);
    let query: EventQuery;
    if (!forceFresh && state?.eventCursor) {
      query = {
        cursor: state.eventCursor,
        ...(state.eventLedger !== null ? { checkpointLedger: state.eventLedger } : {}),
      };
    } else if (!forceFresh && this.branch.initialEventCursor) {
      query = {
        cursor: this.branch.initialEventCursor,
        ...(this.branch.initialEventLedger !== null
          ? { checkpointLedger: this.branch.initialEventLedger }
          : {}),
      };
    } else {
      const latest = await this.eventSource.latestLedger();
      const configured = this.branch.initialEventLedger;
      query = {
        startLedger:
          configured !== null && configured <= latest && !forceFresh ? configured : latest,
      };
    }

    let drained: DrainedEvents;
    try {
      drained = await this.#drain(query);
    } catch (error) {
      if (!(error instanceof EventCursorGapError) || forceFresh) throw error;
      await this.alerts.notify({
        severity: "error",
        eventClass: "event_gap",
        branchId: this.branch.id,
        incidentKey: "cursor",
        message: "event cursor gap forced a fresh reconciliation",
      });
      return this.#synchronize(true, notifyCandidateChanges);
    }

    const accumulated = [...drained.events];
    this.#applyImmediateSafety(accumulated);
    let report: ReconciliationReport | null = null;
    for (let pass = 1; pass <= this.replayMaxPages; pass += 1) {
      report = await this.reconciler.prepareFullReconciliation(
        this.branch,
        combineEventImpacts(accumulated).troveIds,
      );
      const replay = await this.#drain({
        cursor: drained.cursor,
        checkpointLedger: drained.checkpointLedger,
      });
      accumulated.push(...replay.events);
      this.#applyImmediateSafety(replay.events);
      drained = replay;
      const highestEventLedger = this.#highestEventLedger(accumulated);
      const stateCoversEvents =
        highestEventLedger === null || report.policy.ledger >= highestEventLedger;
      if (replay.events.length === 0 && stateCoversEvents) break;
      if (pass === this.replayMaxPages) {
        throw new Error(
          stateCoversEvents
            ? `event replay did not stabilize after ${this.replayMaxPages} passes`
            : `reconciliation ledger ${report.policy.ledger} did not reach event ledger ${highestEventLedger}`,
        );
      }
    }
    if (!report) throw new Error("full reconciliation produced no report");
    state = this.store.getBranchState(this.branch.id);
    this.store.commitEventPage({
      branchId: this.branch.id,
      checkpoint: { cursor: drained.cursor, ledger: drained.checkpointLedger },
      events: accumulated,
      alerts: this.#protocolAlerts(accumulated),
      update: {
        branchId: this.branch.id,
        policy: report.policy,
        compatibility: state?.compatibilityBlocked ? "incompatible" : report.compatibility,
        troves: report.troves,
        ready: report.ready && !state?.compatibilityBlocked,
        reconciledAt: report.reconciledAt ?? new Date().toISOString(),
      },
    });
    const finalState = this.store.getBranchState(this.branch.id);
    const finalReport = {
      ...report,
      compatibility: finalState?.compatibility ?? report.compatibility,
      ready: finalState?.ready ?? false,
    };
    this.#recordEventProgress(drained);
    this.metrics.recordEvents(
      this.branch.id,
      accumulated.map((event) => event.family),
    );
    this.#onSuccess(finalReport);
    if (notifyCandidateChanges) await this.#publishCandidateChanges(before, finalReport);
    await this.#flushPendingAlerts();
  }

  /** Drains pending events; resolves to the newest ledger the event RPC reported (null: none read). */
  async #pollEvents(): Promise<bigint | null> {
    const state = this.store.getBranchState(this.branch.id);
    if (!state?.eventCursor) {
      await this.#synchronize(false, true);
      return null;
    }
    let observedLedger: bigint | null = null;
    let query: EventQuery = {
      cursor: state.eventCursor,
      ...(state.eventLedger !== null ? { checkpointLedger: state.eventLedger } : {}),
    };
    for (let pageNumber = 1; pageNumber <= this.replayMaxPages; pageNumber += 1) {
      let page: DrainedEvents;
      try {
        page = await this.#drain(query, 1, true);
      } catch (error) {
        if (!(error instanceof EventCursorGapError)) throw error;
        await this.alerts.notify({
          severity: "error",
          eventClass: "event_gap",
          branchId: this.branch.id,
          incidentKey: "cursor",
          message: "event cursor was rejected; rebuilding from a fresh checkpoint",
        });
        await this.#synchronize(true, true);
        return null;
      }
      observedLedger = page.latestLedger;
      const before = this.#candidateStates();
      this.#applyImmediateSafety(page.events);
      const impact = combineEventImpacts(page.events);
      const report = await this.reconciler.prepareEventRefresh(this.branch, impact);
      const highestEventLedger = this.#highestEventLedger(page.events);
      if (report && highestEventLedger !== null && report.policy.ledger < highestEventLedger) {
        throw new Error(
          `event refresh ledger ${report.policy.ledger} did not reach event ledger ${highestEventLedger}`,
        );
      }
      const currentState = this.store.getBranchState(this.branch.id);
      this.store.commitEventPage({
        branchId: this.branch.id,
        checkpoint: { cursor: page.cursor, ledger: page.checkpointLedger },
        events: page.events,
        alerts: this.#protocolAlerts(page.events),
        update: report
          ? {
              branchId: this.branch.id,
              policy: report.policy,
              compatibility: currentState?.compatibilityBlocked
                ? "incompatible"
                : report.compatibility,
              troves: report.troves,
              ready: report.ready && !currentState?.compatibilityBlocked,
              ...(report.reconciledAt ? { reconciledAt: report.reconciledAt } : {}),
            }
          : null,
      });
      this.#recordEventProgress(page);
      this.metrics.recordEvents(
        this.branch.id,
        page.events.map((event) => event.family),
      );
      if (report) {
        const persisted = this.store.getBranchState(this.branch.id);
        this.#onSuccess({
          ...report,
          compatibility: persisted?.compatibility ?? report.compatibility,
          ready: persisted?.ready ?? false,
        });
        await this.#publishCandidateChanges(before, report);
      }
      await this.#flushPendingAlerts();
      if (!page.fullPage) return observedLedger;
      query = { cursor: page.cursor, checkpointLedger: page.checkpointLedger };
      if (pageNumber === this.replayMaxPages) {
        throw new Error(`event polling exceeded ${this.replayMaxPages} pages`);
      }
    }
    return observedLedger;
  }

  async #drain(
    query: EventQuery,
    maximumPages = this.replayMaxPages,
    allowPartial = false,
  ): Promise<DrainedEvents> {
    const events: ProtocolEvent[] = [];
    let cursor = "";
    let checkpointLedger = 0n;
    let latestLedger = 0n;
    let current = query;
    for (let pageNumber = 1; pageNumber <= maximumPages; pageNumber += 1) {
      const page = await this.eventSource.readPage(this.branch, current);
      events.push(...page.events);
      cursor = page.checkpoint.cursor;
      checkpointLedger = page.checkpoint.ledger;
      latestLedger = page.latestLedger;
      if (!page.fullPage) {
        return { events, cursor, checkpointLedger, latestLedger, fullPage: false };
      }
      current = { cursor };
    }
    if (!allowPartial) {
      throw new Error(`event replay exceeded the configured ${maximumPages}-page bound`);
    }
    return { events, cursor, checkpointLedger, latestLedger, fullPage: true };
  }

  #applyImmediateSafety(events: readonly ProtocolEvent[]): void {
    const terminalPriceFeed = events.find(
      (event) =>
        (event.family === "price_feed" && /terminal_failure|failure_reported/.test(event.action)) ||
        (event.family === "branch" && event.action === "price_feed_failure"),
    );
    if (terminalPriceFeed) {
      this.store.blockBranchExecution(
        this.branch.id,
        "terminal price-feed failure permanently disables liquidation execution for this branch",
      );
      this.metrics.recordBranchReady(this.branch.id, false);
    }
    const executedUpgrade = events.find((event) => {
      if (event.family !== "upgrade" || event.action !== "execute") return false;
      const contractKey = Object.entries(this.branch.contracts).find(
        ([, contractId]) => contractId === event.contractId,
      )?.[0] as keyof NormalizedBranch["artifactHashes"] | undefined;
      const approvedHash = contractKey ? this.branch.artifactHashes[contractKey] : undefined;
      const observedHash = event.topics[2]?.toLowerCase();
      return !approvedHash || approvedHash.toLowerCase() !== observedHash;
    });
    if (executedUpgrade) {
      this.store.blockBranchCompatibility(
        this.branch.id,
        "executed contract upgrade requires a reviewed manifest and compatibility record",
      );
      this.metrics.recordBranchReady(this.branch.id, false);
    }
  }

  #recordEventProgress(page: DrainedEvents): void {
    this.metrics.recordEventProgress(this.branch.id, page.checkpointLedger, page.latestLedger);
  }

  #highestEventLedger(events: readonly ProtocolEvent[]): bigint | null {
    let highest: bigint | null = null;
    for (const event of events) {
      if (highest === null || event.ledger > highest) highest = event.ledger;
    }
    return highest;
  }

  #protocolAlerts(events: readonly ProtocolEvent[]): PendingAlertInput[] {
    return events.map((event) => ({
      id: `protocol:${this.branch.id}:${event.id}`,
      branchId: this.branch.id,
      alert: {
        severity: eventSeverity(event),
        eventClass: `protocol_${event.family}`,
        branchId: this.branch.id,
        incidentKey: `${event.family}:${event.action}`,
        message: `Lucent ${event.family} event: ${event.action}`,
        fields: {
          ledger: event.ledger.toString(),
          contract: event.contractId,
          troveId: event.troveId,
        },
      },
    }));
  }

  async #flushPendingAlerts(): Promise<void> {
    for (;;) {
      const pending = this.store.listPendingAlerts(this.branch.id, 100);
      if (pending.length === 0) return;
      for (const item of pending) {
        const result = await this.alerts.dispatch(item.alert);
        if (result === "failed") return;
        this.store.markAlertDelivered(item.id);
      }
      if (pending.length < 100) return;
    }
  }

  async #publishCandidateChanges(
    before: ReadonlyMap<number, boolean>,
    report: ReconciliationReport,
  ): Promise<void> {
    await Promise.all(
      report.troves.map(async (trove) => {
        const wasLiquidatable = before.get(trove.id) ?? false;
        if (!wasLiquidatable && trove.liquidatable) {
          await this.alerts.incident({
            severity: "warn",
            eventClass: "candidate_liquidatable",
            branchId: this.branch.id,
            incidentKey: `trove:${trove.id}`,
            message: `trove ${trove.id} entered the liquidation zone`,
          });
        } else if (wasLiquidatable && !trove.liquidatable) {
          await this.alerts.recover({
            severity: "info",
            eventClass: "candidate_liquidatable",
            branchId: this.branch.id,
            incidentKey: `trove:${trove.id}`,
            message: `trove ${trove.id} left the liquidation zone`,
          });
        }
      }),
    );
  }

  #onSuccess(result: ReconciliationReport): void {
    this.#lastPolicyAt = Date.now();
    this.progress.observe(this.branch.id, result.policy.ledger);
    this.metrics.recordReconciliation(result);
    const log = result.ready
      ? this.logger.info.bind(this.logger)
      : this.logger.error.bind(this.logger);
    log(
      {
        branch: this.branch.id,
        component: "branch-worker",
        kind: result.kind,
        ledger: result.policy.ledger.toString(),
        troves: result.troves.length,
        candidates: result.liquidatableTroves,
        compatibility: result.compatibility,
        compatibilityReasons: result.compatibilityReasons,
      },
      "branch state refreshed",
    );
  }
}
