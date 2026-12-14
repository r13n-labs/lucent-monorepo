import { Counter, Gauge, Registry } from "prom-client";

import { LensMetrics } from "../../shared/observability/lens-metrics.js";
import { type RpcRole, RpcRequestMetrics } from "../../shared/observability/rpc-request-metrics.js";
import type { RpcEndpointStatus } from "../../shared/stellar/rpc-pool.js";
import { endpointLabel } from "../../shared/stellar/rpc-url.js";
import type { RedemptionPolicyDecision } from "../domain/policy.js";
import type { RedemptionSnapshot } from "../ports/redemption-reader.js";
import { redemptionExecutionBlockers } from "../services/readiness.js";

export class RedemptionMetrics {
  readonly registry = new Registry();
  readonly rpcRequests = new RpcRequestMetrics(
    this.registry,
    "redemption",
    "lucent_redemption_rpc",
  );
  readonly lens = new LensMetrics(this.registry, "redemption", "lucent_redemption_lens");
  readonly #ready: Gauge;
  readonly #latestLedger: Gauge;
  readonly #blocked: Gauge;
  readonly #baseRate: Gauge;
  readonly #branchRate: Gauge;
  readonly #projectedDebt: Gauge;
  readonly #projectedCollateral: Gauge;
  readonly #rpcHealthy: Gauge;
  readonly #rpcFailures: Gauge;
  readonly #rpcCircuitOpen: Gauge;
  readonly #signerReady: Gauge;
  readonly #unresolvedRecovery: Gauge;
  readonly #exposureLatched: Gauge;
  readonly #refreshes: Counter;
  readonly #automationRunning: Gauge;
  readonly #automationPaused: Gauge;
  readonly #approvalPending: Gauge;
  readonly #policyReady: Gauge;
  readonly #expectedProfit: Gauge;
  readonly #automationAttempts: Counter;
  readonly #automationFailures: Counter;

  constructor(
    environment: string,
    private readonly maximumFee: bigint,
  ) {
    const registers = [this.registry];
    new Gauge({
      name: "lucent_redemption_bot_info",
      help: "Lucent redemption bot build information",
      labelNames: ["version", "environment"],
      registers,
    }).set({ version: "0.1.0", environment }, 1);
    this.#ready = new Gauge({
      name: "lucent_redemption_ready",
      help: "Whether the latest redemption quote passes monitor preflight checks",
      registers,
    });
    this.#latestLedger = new Gauge({
      name: "lucent_redemption_latest_ledger",
      help: "Latest ledger observed by the redemption monitor",
      registers,
    });
    this.#blocked = new Gauge({
      name: "lucent_redemption_blockers",
      help: "Number of fail-closed blockers in the latest quote",
      registers,
    });
    this.#baseRate = new Gauge({
      name: "lucent_redemption_decayed_base_rate",
      help: "Registry decayed base rate in protocol precision",
      registers,
    });
    this.#branchRate = new Gauge({
      name: "lucent_redemption_branch_rate",
      help: "Amount-specific redemption rate in protocol precision",
      labelNames: ["branch"],
      registers,
    });
    this.#projectedDebt = new Gauge({
      name: "lucent_redemption_projected_debt_base_units",
      help: "Projected redeemed debt for the configured quote",
      registers,
    });
    this.#projectedCollateral = new Gauge({
      name: "lucent_redemption_projected_collateral_base_units",
      help: "Projected net collateral for the configured quote",
      registers,
    });
    this.#rpcHealthy = new Gauge({
      name: "lucent_redemption_rpc_healthy",
      help: "Whether a configured redemption RPC last succeeded",
      labelNames: ["role", "endpoint"],
      registers,
    });
    this.#rpcFailures = new Gauge({
      name: "lucent_redemption_rpc_consecutive_failures",
      help: "Consecutive failures observed for a redemption RPC endpoint",
      labelNames: ["role", "endpoint"],
      registers,
    });
    this.#rpcCircuitOpen = new Gauge({
      name: "lucent_redemption_rpc_circuit_open",
      help: "Whether a redemption RPC endpoint is temporarily removed from normal selection",
      labelNames: ["role", "endpoint"],
      registers,
    });
    this.#signerReady = new Gauge({
      name: "lucent_redemption_signer_ready",
      help: "Whether the configured redemption execution signer passed its latest health check",
      registers,
    });
    this.#unresolvedRecovery = new Gauge({
      name: "lucent_redemption_unresolved_recovery_records",
      help: "Number of active redemption or swap records requiring recovery",
      registers,
    });
    this.#exposureLatched = new Gauge({
      name: "lucent_redemption_exposure_latched",
      help: "Whether unresolved cycle inventory exposure is latched",
      registers,
    });
    this.#refreshes = new Counter({
      name: "lucent_redemption_refreshes_total",
      help: "Redemption quote refresh attempts",
      labelNames: ["result"],
      registers,
    });
    this.#automationRunning = new Gauge({
      name: "lucent_redemption_automation_running",
      help: "Whether the automated redemption worker is running",
      registers,
    });
    this.#automationPaused = new Gauge({
      name: "lucent_redemption_automation_paused",
      help: "Whether persistent automated redemption execution is paused",
      registers,
    });
    this.#approvalPending = new Gauge({
      name: "lucent_redemption_approval_pending",
      help: "Whether an unexpired one-shot redemption approval is pending",
      registers,
    });
    this.#policyReady = new Gauge({
      name: "lucent_redemption_policy_ready",
      help: "Whether the latest automated redemption policy evaluation passed",
      registers,
    });
    this.#expectedProfit = new Gauge({
      name: "lucent_redemption_expected_profit_base_units",
      help: "Latest expected automated redemption profit in the configured valuation asset",
      registers,
    });
    this.#automationAttempts = new Counter({
      name: "lucent_redemption_automation_attempts_total",
      help: "Automated redemption attempts reaching a terminal or recovery state",
      labelNames: ["state"],
      registers,
    });
    this.#automationFailures = new Counter({
      name: "lucent_redemption_automation_failures_total",
      help: "Automated redemption policy or worker failures",
      registers,
    });
  }

  recordSnapshot(snapshot: RedemptionSnapshot): void {
    const blockers = redemptionExecutionBlockers(snapshot, this.maximumFee);
    this.#refreshes.inc({ result: "success" });
    this.#ready.set(blockers.length === 0 ? 1 : 0);
    this.#latestLedger.set(Number(snapshot.ledger));
    this.#blocked.set(blockers.length);
    this.#baseRate.set(Number(snapshot.decayedBaseRate));
    this.#branchRate.reset();
    for (const branch of snapshot.branches) {
      if (branch.redemptionRate !== null) {
        this.#branchRate.set({ branch: branch.id }, Number(branch.redemptionRate));
      }
    }
    this.#projectedDebt.set(Number(snapshot.projection?.redeemedDebt ?? 0n));
    this.#projectedCollateral.set(Number(snapshot.projection?.collateralSent ?? 0n));
  }

  /** A refresh that proved no ledger closed since the last snapshot, so it re-read nothing. */
  recordSkipped(): void {
    this.#refreshes.inc({ result: "skipped" });
  }

  recordFailure(): void {
    this.#refreshes.inc({ result: "failure" });
    this.#ready.set(0);
  }

  recordRpcStatuses(statuses: RpcEndpointStatus[], role: RpcRole = "read"): void {
    this.rpcRequests.recordThrottle(statuses, role);
    for (const status of statuses) {
      const labels = { role, endpoint: endpointLabel(status.url) };
      this.#rpcHealthy.set(labels, status.healthy ? 1 : 0);
      this.#rpcFailures.set(labels, status.failures);
      this.#rpcCircuitOpen.set(
        labels,
        status.cooldownUntil && Date.parse(status.cooldownUntil) > Date.now() ? 1 : 0,
      );
    }
  }

  recordSignerReady(ready: boolean): void {
    this.#signerReady.set(ready ? 1 : 0);
  }

  recordRecoveryRisk(unresolvedRecords: number, exposureLatched: boolean): void {
    this.#unresolvedRecovery.set(unresolvedRecords);
    this.#exposureLatched.set(exposureLatched ? 1 : 0);
  }

  recordAutomationEnabled(running: boolean): void {
    this.#automationRunning.set(running ? 1 : 0);
  }

  recordAutomationControl(paused: boolean, approvalPending: boolean): void {
    this.#automationPaused.set(paused ? 1 : 0);
    this.#approvalPending.set(approvalPending ? 1 : 0);
  }

  recordAutomationDecision(decision: RedemptionPolicyDecision): void {
    this.#policyReady.set(decision.ready ? 1 : 0);
    this.#expectedProfit.set(Number(decision.expectedProfit ?? 0n));
  }

  recordCycleDecision(ready: boolean, expectedProfit: bigint): void {
    this.#policyReady.set(ready ? 1 : 0);
    this.#expectedProfit.set(Number(expectedProfit));
  }

  recordAutomationAttempt(state: string): void {
    this.#automationAttempts.inc({ state });
  }

  recordAutomationFailure(): void {
    this.#automationFailures.inc();
  }
}
