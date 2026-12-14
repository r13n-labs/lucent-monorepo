import { createHash } from "node:crypto";

import type { AlertManager } from "../../shared/observability/alert-manager.js";
import {
  approvalExpired,
  ScopedAutomationControl,
} from "../../shared/services/automation-control.js";
import type { RedemptionAppConfig } from "../config/schema.js";
import type { RedemptionCycle } from "../domain/cycle.js";
import { type SizingEvidence, sizingPolicyRecord } from "../domain/sizing.js";
import type { RedemptionMetrics } from "../observability/metrics.js";
import type { RedemptionControl, RedemptionSqliteStore } from "../storage/sqlite-store.js";
import { RedemptionCyclePolicyError, type RedemptionCycleService } from "./cycle-service.js";

type CycleLogger = {
  info(data: unknown, message: string): void;
  warn(data: unknown, message: string): void;
  error(data: unknown, message: string): void;
};

export type RedemptionCycleAutomationStatus = {
  latestSizingDecision: SizingEvidence | null;
  enabled: true;
  fundingMode: "aquarius";
  running: boolean;
  busy: boolean;
  paused: boolean;
  approvalRequired: boolean;
  approvalPending: boolean;
  approvalExpiresAt: string | null;
  policyReady: boolean;
  policyBlockers: string[];
  latestCycleId: string | null;
  latestCycleState: RedemptionCycle["state"] | null;
  unresolvedExposureCycleId: string | null;
  cooldownUntil: string | null;
  worstCaseProfit: bigint | null;
  nextEvaluationAt: string | null;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
};

export class RedemptionCycleAutomationWorker {
  readonly #approvalScope: string;
  readonly #control: ScopedAutomationControl<RedemptionControl>;
  #running = false;
  #timer: NodeJS.Timeout | null = null;
  #tickPromise: Promise<void> | null = null;
  #latestCycle: RedemptionCycle | null = null;
  #policyBlockers: string[] = [];
  #lastRunAt: string | null = null;
  #lastSuccessAt: string | null = null;
  #lastError: string | null = null;
  #retryAfterMs = 0;
  #evaluated = false;

  constructor(
    private readonly config: RedemptionAppConfig,
    private readonly cycles: RedemptionCycleService,
    private readonly store: RedemptionSqliteStore,
    private readonly metrics: RedemptionMetrics,
    private readonly logger: CycleLogger,
    private alerts?: AlertManager,
    private readonly clock: () => number = Date.now,
  ) {
    const aquarius = config.runtime.aquarius;
    if (!aquarius) throw new Error("Aquarius automation configuration is unavailable");
    this.#approvalScope = createHash("sha256")
      .update(
        [
          cycles.networkFingerprint,
          cycles.sourceAccount,
          config.runtime.operatorToken ?? "no-operator-token",
          config.runtime.amount,
          config.runtime.requireApproval,
          aquarius.sizing ? JSON.stringify(sizingPolicyRecord(aquarius.sizing)) : "fixed",
          config.runtime.maximumFee,
          config.runtime.maximumTransactionFeeStroops,
          aquarius.routerId,
          aquarius.routerWasmSha256,
          aquarius.settlementAssetSac,
          aquarius.buyPoolId,
          aquarius.buyPoolHash,
          aquarius.poolWasmSha256Allowlist.join(","),
          aquarius.sellPoolAllowlist.join(","),
          aquarius.buyBufferBps,
          aquarius.buySlippageBps,
          aquarius.sellSlippageBps,
          aquarius.minimumProfitBaseUnits,
          aquarius.minimumSettlementReserveBaseUnits,
          aquarius.maximumRouteHops,
          aquarius.quoteTtlMs,
          config.runtime.maxSnapshotAgeMs,
          config.runtime.transactionTimeoutSeconds,
          config.runtime.authLedgerTtl,
          config.runtime.minimumSignerBalanceStroops,
          config.runtime.minimumInclusionFeeStroops,
          config.runtime.inclusionFeePercentile ?? "off",
          config.runtime.inclusionFeeMultiplierBps,
          config.runtime.inclusionFeeFlatStroops,
          config.runtime.cooldownMs,
        ].join(":"),
      )
      .digest("hex");
    this.#control = new ScopedAutomationControl(
      this.store,
      this.#approvalScope,
      (paused, pending) => this.metrics.recordAutomationControl(paused, pending),
    );
  }

  setAlertManager(alerts: AlertManager): void {
    this.alerts = alerts;
  }

  status(): RedemptionCycleAutomationStatus {
    const nowMs = this.clock();
    const control = this.store.getControl(this.#approvalScope);
    const expired = approvalExpired(control, nowMs);
    const retryActive = nowMs < this.#retryAfterMs;
    const latestPersisted = this.store.listRecentCycles(
      this.cycles.networkFingerprint,
      this.cycles.sourceAccount,
      1,
    )[0];
    const exposed = this.store.latestManualInterventionCycle(
      this.cycles.networkFingerprint,
      this.cycles.sourceAccount,
    );
    const latestConfirmed = this.store.latestConfirmedCycle(
      this.cycles.networkFingerprint,
      this.cycles.sourceAccount,
    );
    const blockers: string[] = [];
    if (control.paused) blockers.push("redemption cycle automation is paused");
    if (this.config.runtime.requireApproval && (!control.approvalPending || expired)) {
      blockers.push(expired ? "one-shot approval expired" : "one-shot approval is required");
    }
    if (this.#policyBlockers.length > 0) {
      blockers.push(...this.#policyBlockers);
    } else if (retryActive) {
      blockers.push("cycle retry backoff is active");
    }
    if (exposed) blockers.push("an earlier redemption cycle has unresolved inventory exposure");
    let cooldownEligibleAtMs = 0;
    if (latestConfirmed) {
      const completedAtMs = Date.parse(latestConfirmed.completedAt ?? "");
      if (!Number.isFinite(completedAtMs)) {
        blockers.push("latest confirmed redemption cycle has an invalid completion time");
      } else {
        cooldownEligibleAtMs = completedAtMs + this.config.runtime.cooldownMs;
        if (nowMs < cooldownEligibleAtMs) blockers.push("redemption cycle cooldown is active");
      }
    }
    const uniqueBlockers = [...new Set(blockers)];
    const latestCycle = this.#latestCycle ?? latestPersisted ?? null;
    return {
      latestSizingDecision: this.cycles.latestSizingDecision ?? null,
      enabled: true,
      fundingMode: "aquarius",
      running: this.#running,
      busy: this.#tickPromise !== null,
      paused: control.paused,
      approvalRequired: this.config.runtime.requireApproval,
      approvalPending: control.approvalPending && !expired,
      approvalExpiresAt: control.approvalPending ? control.approvalExpiresAt : null,
      policyReady: this.#evaluated && uniqueBlockers.length === 0 && this.#lastError === null,
      policyBlockers: uniqueBlockers,
      latestCycleId: latestCycle?.id ?? null,
      latestCycleState: latestCycle?.state ?? null,
      unresolvedExposureCycleId: exposed?.id ?? null,
      cooldownUntil:
        cooldownEligibleAtMs > nowMs ? new Date(cooldownEligibleAtMs).toISOString() : null,
      worstCaseProfit: latestCycle?.plan.worstCaseProfit ?? null,
      nextEvaluationAt:
        Math.max(this.#retryAfterMs, cooldownEligibleAtMs) > nowMs
          ? new Date(Math.max(this.#retryAfterMs, cooldownEligibleAtMs)).toISOString()
          : null,
      lastRunAt: this.#lastRunAt,
      lastSuccessAt: this.#lastSuccessAt,
      lastError: this.#lastError,
    };
  }

  listHistory(limit = 20): RedemptionCycle[] {
    return this.store.listRecentCycles(
      this.cycles.networkFingerprint,
      this.cycles.sourceAccount,
      limit,
    );
  }

  pause(): RedemptionControl {
    const control = this.#control.setPaused(true);
    this.logger.warn({}, "redemption cycle automation paused and pending approval revoked");
    return control;
  }

  resume(): RedemptionControl {
    this.#retryAfterMs = 0;
    const control = this.#control.setPaused(false);
    this.logger.info({}, "redemption cycle automation resumed");
    this.wake();
    return control;
  }

  approveOnce(): RedemptionControl {
    if (!this.config.runtime.requireApproval) {
      throw new Error("one-shot approval is disabled by configuration");
    }
    const active = this.store.listActiveCycles(
      this.cycles.networkFingerprint,
      this.cycles.sourceAccount,
    );
    if (active.length > 0) {
      throw new Error(`active redemption cycle ${active[0]?.id} is already being recovered`);
    }
    const exposed = this.store.latestManualInterventionCycle(
      this.cycles.networkFingerprint,
      this.cycles.sourceAccount,
    );
    if (exposed) {
      throw new Error(`cycle ${exposed.id} has unresolved inventory exposure`);
    }
    const latestConfirmed = this.store.latestConfirmedCycle(
      this.cycles.networkFingerprint,
      this.cycles.sourceAccount,
    );
    if (latestConfirmed?.completedAt) {
      const eligibleAtMs = Date.parse(latestConfirmed.completedAt) + this.config.runtime.cooldownMs;
      if (!Number.isFinite(eligibleAtMs)) {
        throw new Error(`confirmed cycle ${latestConfirmed.id} has an invalid completion time`);
      }
      if (this.clock() < eligibleAtMs) {
        throw new Error(
          `redemption cycle cooldown remains active until ${new Date(eligibleAtMs).toISOString()}`,
        );
      }
    }
    const control = this.#control.grant(this.config.runtime.approvalTtlMs);
    this.#retryAfterMs = 0;
    this.logger.info(
      { approvalExpiresAt: control.approvalExpiresAt },
      "one-shot redemption-cycle approval granted",
    );
    this.wake();
    return control;
  }

  wake(): void {
    if (this.#running) void this.tick();
  }

  async start(): Promise<void> {
    if (this.#running) return;
    if (this.config.runtime.aquarius?.sizing) this.pause();
    this.#running = true;
    this.metrics.recordAutomationEnabled(true);
    await this.tick();
    this.#timer = setInterval(() => void this.tick(), this.config.runtime.pollIntervalMs);
    this.logger.info(
      { pollIntervalMs: this.config.runtime.pollIntervalMs },
      "Aquarius-funded redemption cycle worker started",
    );
  }

  async stop(): Promise<void> {
    this.#running = false;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#tickPromise;
    this.metrics.recordAutomationEnabled(false);
  }

  async tick(): Promise<void> {
    if (this.#tickPromise) return this.#tickPromise;
    this.#tickPromise = this.#runTick();
    try {
      await this.#tickPromise;
    } finally {
      this.#tickPromise = null;
    }
  }

  async #runTick(): Promise<void> {
    const nowMs = this.clock();
    this.#lastRunAt = new Date(nowMs).toISOString();
    try {
      let control = this.store.getControl(this.#approvalScope);
      if (approvalExpired(control, nowMs)) control = this.store.revokeOneShotApproval();
      this.metrics.recordAutomationControl(control.paused, control.approvalPending);
      const active = this.store.listActiveCycles(
        this.cycles.networkFingerprint,
        this.cycles.sourceAccount,
      )[0];
      if (active && control.paused && !this.#hasPersistedLegToReconcile(active)) return;
      if (!active) {
        if (control.paused) return;
        const exposed = this.store.latestManualInterventionCycle(
          this.cycles.networkFingerprint,
          this.cycles.sourceAccount,
        );
        if (exposed) {
          this.#evaluated = true;
          this.#latestCycle = exposed;
          this.#policyBlockers = ["an earlier redemption cycle has unresolved inventory exposure"];
          this.#lastError = exposed.errorMessage ?? "redemption cycle requires manual intervention";
          return;
        }
        const latestConfirmed = this.store.latestConfirmedCycle(
          this.cycles.networkFingerprint,
          this.cycles.sourceAccount,
        );
        if (latestConfirmed) {
          const completedAtMs = Date.parse(latestConfirmed.completedAt ?? "");
          if (!Number.isFinite(completedAtMs)) {
            throw new Error(`confirmed cycle ${latestConfirmed.id} has an invalid completion time`);
          }
          const eligibleAtMs = completedAtMs + this.config.runtime.cooldownMs;
          if (nowMs < eligibleAtMs) {
            this.#evaluated = true;
            this.#latestCycle = latestConfirmed;
            this.#policyBlockers = ["redemption cycle cooldown is active"];
            this.#lastError = null;
            this.#retryAfterMs = eligibleAtMs;
            return;
          }
        }
        if (this.config.runtime.requireApproval && !control.approvalPending) return;
        if (nowMs < this.#retryAfterMs) return;
      }

      const assertNotPaused = (): void => {
        if (this.store.getControl(this.#approvalScope).paused) {
          throw new RedemptionCyclePolicyError("redemption cycle was paused", [
            "redemption cycle automation is paused",
          ]);
        }
      };
      const cycle = await this.cycles.run({
        submitEnabled: true,
        onEvent: (event) =>
          this.logger.info(
            JSON.parse(
              JSON.stringify(event, (_, value) =>
                typeof value === "bigint" ? value.toString() : value,
              ),
            ),
            "redemption cycle evidence",
          ),
        allowTransaction: assertNotPaused,
        allowNextLeg: assertNotPaused,
        authorizeFirstSubmission: () => {
          assertNotPaused();
          if (
            this.config.runtime.requireApproval &&
            !this.store.consumeOneShotApproval(this.#approvalScope)
          ) {
            throw new RedemptionCyclePolicyError("one-shot cycle approval is missing or expired", [
              "one-shot approval is required",
            ]);
          }
        },
      });
      this.#evaluated = true;
      this.#latestCycle = cycle;
      this.#policyBlockers = cycle.errorMessage ? [cycle.errorMessage] : [];
      this.metrics.recordCycleDecision(cycle.state === "Confirmed", cycle.plan.worstCaseProfit);
      this.metrics.recordAutomationAttempt(cycle.state);
      if (cycle.state === "Confirmed") {
        this.#lastSuccessAt = new Date(this.clock()).toISOString();
        this.#lastError = null;
        this.#retryAfterMs = 0;
        await this.alerts?.notify({
          severity: "info",
          eventClass: "redemption-cycle",
          branchId: null,
          incidentKey: cycle.id,
          message: "Aquarius-funded redemption cycle confirmed",
          fields: {
            cycleId: cycle.id,
            conservativeProfitAfterMaximumFees:
              cycle.result?.conservativeProfitAfterMaximumFees.toString() ?? null,
            actualFeeStroops: cycle.result?.actualFeeStroops?.toString() ?? null,
            estimatedNetProfitAfterActualFees:
              cycle.result?.estimatedNetProfitAfterActualFees?.toString() ?? null,
          },
        });
        return;
      }
      this.#lastError = cycle.errorMessage ?? `redemption cycle ended in ${cycle.state}`;
      this.#retryAfterMs = this.clock() + this.config.runtime.policyRetryMs;
      if (cycle.state === "PolicyRejected") {
        await this.alerts?.notify({
          severity: "warn",
          eventClass: "redemption-cycle-policy",
          branchId: null,
          incidentKey: cycle.errorClassification ?? "cycle-policy-rejected",
          message: "Aquarius-funded redemption cycle was blocked by policy",
          fields: { cycleId: cycle.id, blockers: cycle.errorMessage },
        });
        return;
      }
      this.metrics.recordAutomationFailure();
      await this.alerts?.incident({
        severity: "error",
        eventClass: "redemption-cycle",
        branchId: null,
        incidentKey: cycle.id,
        message: `Redemption cycle ended in ${cycle.state}`,
        fields: { cycleId: cycle.id, error: cycle.errorMessage },
      });
    } catch (error) {
      this.#evaluated = true;
      const message = error instanceof Error ? error.message : String(error);
      this.#lastError = message;
      this.#policyBlockers =
        error instanceof RedemptionCyclePolicyError ? [...error.blockers] : [message];
      this.#retryAfterMs = this.clock() + this.config.runtime.policyRetryMs;
      this.metrics.recordAutomationFailure();
      if (error instanceof RedemptionCyclePolicyError) return;
      this.logger.error({ error: message }, "redemption cycle worker tick failed");
      await this.alerts?.incident({
        severity: "error",
        eventClass: "redemption-cycle",
        branchId: null,
        incidentKey: "worker-failure",
        message: "Redemption cycle worker failed",
        fields: { error: message },
      });
    }
  }

  #hasPersistedLegToReconcile(cycle: RedemptionCycle): boolean {
    if (cycle.state === "Buying") return this.store.getSwap(cycle.buyAttemptId) !== null;
    if (cycle.state === "Redeeming") return this.store.get(cycle.redemptionAttemptId) !== null;
    if (cycle.state === "Selling") return this.store.getSwap(cycle.sellAttemptId) !== null;
    return false;
  }
}
