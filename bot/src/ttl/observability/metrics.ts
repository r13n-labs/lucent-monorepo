import { Counter, Gauge, Registry } from "prom-client";

import { type RpcRole, RpcRequestMetrics } from "../../shared/observability/rpc-request-metrics.js";
import type { RpcEndpointStatus } from "../../shared/stellar/rpc-pool.js";
import { endpointLabel } from "../../shared/stellar/rpc-url.js";
import type { TtlAuditSnapshot, TtlHealthState, TtlTargetKind } from "../domain/ttl-target.js";

const KINDS: TtlTargetKind[] = [
  "contract_instance",
  "contract_code",
  "asset_instance",
  "persistent_contract_data",
];
const STATES: TtlHealthState[] = [
  "healthy",
  "warning",
  "renewal",
  "critical",
  "missing",
  "incompatible",
];

export class TtlMetrics {
  readonly registry = new Registry();
  readonly rpcRequests = new RpcRequestMetrics(this.registry, "ttl", "lucent_ttl_rpc");
  readonly #latestLedger: Gauge;
  readonly #inventoryComplete: Gauge;
  readonly #productionReady: Gauge;
  readonly #targetCount: Gauge;
  readonly #minimumRemaining: Gauge;
  readonly #rpcHealthy: Gauge;
  readonly #rpcFailures: Gauge;
  readonly #readRpcQuorumReady: Gauge;
  readonly #audits: Counter;
  readonly #automationRunning: Gauge;
  readonly #automationPaused: Gauge;
  readonly #renewalCandidates: Gauge;
  readonly #emergencyTargets: Gauge;
  readonly #unresolvedAttempts: Gauge;
  readonly #signerReady: Gauge;
  readonly #signerBalance: Gauge;
  readonly #signerBalanceReady: Gauge;
  readonly #spend24h: Gauge;
  readonly #softBudgetExceeded: Gauge;
  readonly #attempts: Counter;
  readonly #automationFailures: Counter;
  readonly #fees: Counter;
  readonly #feePerEntry: Gauge;

  constructor(environment: string) {
    const registers = [this.registry];
    new Gauge({
      name: "lucent_ttl_bot_info",
      help: "Lucent TTL auditor build information",
      labelNames: ["version", "environment", "mode"],
      registers,
    }).set({ version: "0.1.0", environment, mode: "persistent-audit" }, 1);
    this.#latestLedger = new Gauge({
      name: "lucent_ttl_latest_ledger",
      help: "Latest ledger observed by the TTL auditor",
      registers,
    });
    this.#inventoryComplete = new Gauge({
      name: "lucent_ttl_static_inventory_complete",
      help: "Whether all required static Lucent deployment targets are configured",
      registers,
    });
    this.#productionReady = new Gauge({
      name: "lucent_ttl_production_ready",
      help: "Whether static and persistent inventory coverage passed the production gate",
      registers,
    });
    this.#targetCount = new Gauge({
      name: "lucent_ttl_targets",
      help: "Latest TTL target count by ledger-entry kind and health state",
      labelNames: ["kind", "state"],
      registers,
    });
    this.#minimumRemaining = new Gauge({
      name: "lucent_ttl_minimum_remaining_ledgers",
      help: "Minimum known remaining TTL by ledger-entry kind",
      labelNames: ["kind"],
      registers,
    });
    this.#rpcHealthy = new Gauge({
      name: "lucent_ttl_rpc_healthy",
      help: "Whether a configured TTL read RPC last succeeded",
      labelNames: ["role", "endpoint"],
      registers,
    });
    this.#rpcFailures = new Gauge({
      name: "lucent_ttl_rpc_failures",
      help: "Failures observed for a TTL read RPC endpoint",
      labelNames: ["role", "endpoint"],
      registers,
    });
    this.#readRpcQuorumReady = new Gauge({
      name: "lucent_ttl_read_rpc_quorum_ready",
      help: "Whether healthy TTL read RPCs meet the configured recovery quorum",
      registers,
    });
    this.#audits = new Counter({
      name: "lucent_ttl_audits_total",
      help: "TTL audit attempts",
      labelNames: ["result"],
      registers,
    });
    this.#automationRunning = new Gauge({
      name: "lucent_ttl_automation_running",
      help: "Whether the automated TTL renewal worker is running",
      registers,
    });
    this.#automationPaused = new Gauge({
      name: "lucent_ttl_automation_paused",
      help: "Whether persistent TTL automation is paused",
      registers,
    });
    this.#renewalCandidates = new Gauge({
      name: "lucent_ttl_renewal_candidates",
      help: "Number of entries in the latest eligible TTL renewal plan",
      registers,
    });
    this.#emergencyTargets = new Gauge({
      name: "lucent_ttl_emergency_targets",
      help: "Number of entries inside the emergency TTL margin",
      registers,
    });
    this.#unresolvedAttempts = new Gauge({
      name: "lucent_ttl_unresolved_attempts",
      help: "Number of durable TTL attempts requiring recovery",
      registers,
    });
    this.#signerReady = new Gauge({
      name: "lucent_ttl_signer_ready",
      help: "Whether the configured TTL signer passed its latest health check",
      registers,
    });
    this.#signerBalance = new Gauge({
      name: "lucent_ttl_signer_balance_stroops",
      help: "Latest verified balance of the dedicated TTL signer in stroops",
      registers,
    });
    this.#signerBalanceReady = new Gauge({
      name: "lucent_ttl_signer_balance_ready",
      help: "Whether the dedicated TTL signer meets its configured balance floor and fee reserve",
      registers,
    });
    this.#spend24h = new Gauge({
      name: "lucent_ttl_fees_stroops_24h",
      help: "Confirmed TTL transaction fees recorded during the last 24 hours",
      registers,
    });
    this.#softBudgetExceeded = new Gauge({
      name: "lucent_ttl_daily_soft_budget_exceeded",
      help: "Whether rolling TTL spend exceeds the configured soft budget",
      registers,
    });
    this.#attempts = new Counter({
      name: "lucent_ttl_attempts_total",
      help: "Automated TTL attempts observed by terminal or recovery state",
      labelNames: ["outcome"],
      registers,
    });
    this.#automationFailures = new Counter({
      name: "lucent_ttl_automation_failures_total",
      help: "TTL automation worker and policy failures",
      registers,
    });
    this.#fees = new Counter({
      name: "lucent_ttl_fees_stroops_total",
      help: "Confirmed on-chain TTL fees observed during this process lifetime",
      registers,
    });
    this.#feePerEntry = new Gauge({
      name: "lucent_ttl_fee_stroops_per_entry",
      help: "Fee per renewed entry for the latest resolved on-chain attempt",
      registers,
    });
    this.#productionReady.set(0);
  }

  recordSnapshot(snapshot: TtlAuditSnapshot): void {
    this.#audits.inc({ result: "success" });
    this.#latestLedger.set(Number(snapshot.latestLedger));
    this.#inventoryComplete.set(snapshot.staticInventoryComplete ? 1 : 0);
    this.#productionReady.set(snapshot.productionReady ? 1 : 0);
    this.#targetCount.reset();
    this.#minimumRemaining.reset();
    for (const kind of KINDS) {
      const targets = snapshot.targets.filter((target) => target.kind === kind);
      for (const state of STATES) {
        this.#targetCount.set(
          { kind, state },
          targets.filter((target) => target.state === state).length,
        );
      }
      const remaining = targets.flatMap((target) =>
        target.remainingLedgers === null ? [] : [target.remainingLedgers],
      );
      if (remaining.length > 0) {
        this.#minimumRemaining.set(
          { kind },
          Number(remaining.reduce((minimum, value) => (value < minimum ? value : minimum))),
        );
      }
    }
  }

  recordFailure(): void {
    this.#audits.inc({ result: "failure" });
  }

  recordRpcStatuses(statuses: RpcEndpointStatus[], role: RpcRole = "read"): void {
    this.rpcRequests.recordThrottle(statuses, role);
    for (const status of statuses) {
      const labels = { role, endpoint: endpointLabel(status.url) };
      this.#rpcHealthy.set(labels, status.healthy ? 1 : 0);
      this.#rpcFailures.set(labels, status.failures);
    }
  }

  recordReadRpcQuorumReady(ready: boolean): void {
    this.#readRpcQuorumReady.set(ready ? 1 : 0);
  }

  recordAutomationRunning(running: boolean): void {
    this.#automationRunning.set(running ? 1 : 0);
  }

  recordAutomationControl(paused: boolean): void {
    this.#automationPaused.set(paused ? 1 : 0);
  }

  recordRenewalCandidates(count: number): void {
    this.#renewalCandidates.set(count);
  }

  recordEmergencyTargets(count: number): void {
    this.#emergencyTargets.set(count);
  }

  recordRecoveryRisk(unresolvedAttempts: number): void {
    this.#unresolvedAttempts.set(unresolvedAttempts);
  }

  recordSignerReady(ready: boolean): void {
    this.#signerReady.set(ready ? 1 : 0);
  }

  recordSignerBalance(balanceStroops: bigint | null, minimumStroops: bigint): void {
    if (balanceStroops !== null) this.#signerBalance.set(Number(balanceStroops));
    this.#signerBalanceReady.set(
      balanceStroops !== null && balanceStroops >= minimumStroops ? 1 : 0,
    );
  }

  recordSpend(feeStroops: bigint, softBudget: bigint): void {
    this.#spend24h.set(Number(feeStroops));
    this.#softBudgetExceeded.set(feeStroops > softBudget ? 1 : 0);
  }

  recordAutomationAttempt(state: string): void {
    this.#attempts.inc({ outcome: state });
  }

  recordAutomationFailure(): void {
    this.#automationFailures.inc();
  }

  recordConfirmedFee(feeStroops: bigint, entryCount: number): void {
    this.#fees.inc(Number(feeStroops));
    if (entryCount > 0) this.#feePerEntry.set(Number(feeStroops) / entryCount);
  }
}
