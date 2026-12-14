import { Counter, Gauge, Histogram, Registry } from "prom-client";

import { LensMetrics } from "../../shared/observability/lens-metrics.js";
import { type RpcRole, RpcRequestMetrics } from "../../shared/observability/rpc-request-metrics.js";
import type { RpcEndpointStatus } from "../../shared/stellar/rpc-pool.js";
import { endpointLabel } from "../../shared/stellar/rpc-url.js";
import type { ReconciliationReport } from "../services/reconciler.js";

const TROVE_STATUSES = [
  "NonExistent",
  "Active",
  "Zombie",
  "ClosedByOwner",
  "ClosedByLiquidation",
] as const;
const COMPATIBILITY_STATUSES = ["unknown", "read-compatible", "verified", "incompatible"] as const;

export class BotMetrics {
  readonly registry = new Registry();
  readonly rpcRequests = new RpcRequestMetrics(this.registry, "liquidation", "lucent_rpc");
  readonly lens = new LensMetrics(this.registry, "liquidation", "lucent_lens");
  readonly #branchReady: Gauge;
  readonly #rpcHealthy: Gauge;
  readonly #latestLedger: Gauge;
  readonly #priceFeedPrice: Gauge;
  readonly #branchMcr: Gauge;
  readonly #compatibility: Gauge;
  readonly #troves: Gauge;
  readonly #candidates: Gauge;
  readonly #lastReconciled: Gauge;
  readonly #reconciliations: Counter;
  readonly #signerBalance: Gauge;
  readonly #signerLease: Gauge;
  readonly #liquidationAttempts: Counter;
  readonly #liquidationTroves: Counter;
  readonly #liquidationConfirmation: Histogram;
  readonly #transactionFee: Gauge;
  readonly #feeCapRejections: Counter;
  readonly #unresolved: Gauge;
  readonly #eventLag: Gauge;
  readonly #liquidationPrice: Gauge;
  readonly #workerRestarts: Counter;
  readonly #events: Counter;
  readonly #stabilityPoolDeposits: Gauge;
  readonly #mintingAllowed: Gauge;
  readonly #bootstrapping: Gauge;
  readonly #priceMetricIds = new Map<string, Set<string>>();

  constructor(environment: string) {
    const registers = [this.registry];
    const info = new Gauge({
      name: "lucent_bot_info",
      help: "Lucent liquidation bot build information",
      labelNames: ["version", "environment"],
      registers,
    });
    info.set({ version: "0.1.0", environment }, 1);
    this.#branchReady = new Gauge({
      name: "lucent_branch_ready",
      help: "Whether a Lucent branch is ready",
      labelNames: ["branch"],
      registers,
    });
    this.#rpcHealthy = new Gauge({
      name: "lucent_rpc_healthy",
      help: "Whether a configured read RPC last succeeded",
      labelNames: ["endpoint"],
      registers,
    });
    this.#latestLedger = new Gauge({
      name: "lucent_last_synced_ledger",
      help: "Latest ledger observed by branch reconciliation",
      labelNames: ["branch"],
      registers,
    });
    this.#priceFeedPrice = new Gauge({
      name: "lucent_price_feed_price",
      help: "Effective Lucent liquidation price in protocol precision",
      labelNames: ["branch"],
      registers,
    });
    this.#branchMcr = new Gauge({
      name: "lucent_branch_mcr",
      help: "Branch minimum collateral ratio in protocol precision",
      labelNames: ["branch"],
      registers,
    });
    this.#compatibility = new Gauge({
      name: "lucent_contract_compatibility_ok",
      help: "Whether monitored contract versions are supported for reads",
      labelNames: ["branch", "status"],
      registers,
    });
    this.#troves = new Gauge({
      name: "lucent_troves",
      help: "Trove count by data source and status",
      labelNames: ["branch", "source", "status"],
      registers,
    });
    this.#candidates = new Gauge({
      name: "lucent_candidates",
      help: "Liquidation candidate counts",
      labelNames: ["branch", "kind"],
      registers,
    });
    this.#lastReconciled = new Gauge({
      name: "lucent_last_reconciled_timestamp_seconds",
      help: "Unix timestamp of the last full reconciliation",
      labelNames: ["branch"],
      registers,
    });
    this.#reconciliations = new Counter({
      name: "lucent_reconciliations_total",
      help: "Reconciliation attempts by type and result",
      labelNames: ["branch", "kind", "result"],
      registers,
    });
    this.#signerBalance = new Gauge({
      name: "lucent_signer_balance_xlm",
      help: "Liquidator native XLM balance",
      registers,
    });
    this.#signerLease = new Gauge({
      name: "lucent_signer_lease_held",
      help: "Whether this process holds the signer lease",
      registers,
    });
    this.#liquidationAttempts = new Counter({
      name: "lucent_liquidation_attempts_total",
      help: "Liquidation attempts by terminal classification",
      labelNames: ["result"],
      registers,
    });
    this.#liquidationTroves = new Counter({
      name: "lucent_liquidation_troves_total",
      help: "Troves included in terminal liquidation outcomes",
      labelNames: ["result"],
      registers,
    });
    this.#liquidationConfirmation = new Histogram({
      name: "lucent_liquidation_confirmation_seconds",
      help: "Time from durable SendStarted marker to terminal confirmation",
      buckets: [1, 2, 5, 10, 20, 30, 60, 120, 300, 600],
      registers,
    });
    this.#transactionFee = new Gauge({
      name: "lucent_transaction_fee_stroops",
      help: "Most recent simulated transaction fee decision by component",
      labelNames: ["component"],
      registers,
    });
    this.#feeCapRejections = new Counter({
      name: "lucent_fee_cap_rejections_total",
      help: "Liquidation simulations rejected by the transaction fee cap",
      registers,
    });
    this.#unresolved = new Gauge({
      name: "lucent_liquidation_unresolved",
      help: "Whether a liquidation transaction remains unresolved",
      registers,
    });
    this.#eventLag = new Gauge({
      name: "lucent_event_lag_ledgers",
      help: "Distance between the event checkpoint and latest observed ledger",
      labelNames: ["branch"],
      registers,
    });
    this.#liquidationPrice = new Gauge({
      name: "lucent_trove_liquidation_price",
      help: "Liquidation price for at most the ten closest open troves per branch",
      labelNames: ["branch", "id"],
      registers,
    });
    this.#workerRestarts = new Counter({
      name: "lucent_worker_restarts_total",
      help: "Branch worker restarts by reason",
      labelNames: ["branch", "reason"],
      registers,
    });
    this.#events = new Counter({
      name: "lucent_events_total",
      help: "Processed Lucent contract events by family and result",
      labelNames: ["branch", "family", "result"],
      registers,
    });
    this.#stabilityPoolDeposits = new Gauge({
      name: "lucent_stability_pool_deposits",
      help: "Current Stability Pool deposits in token base units",
      labelNames: ["branch"],
      registers,
    });
    this.#mintingAllowed = new Gauge({
      name: "lucent_minting_debt_allowed",
      help: "Whether branch debt minting is currently allowed",
      labelNames: ["branch"],
      registers,
    });
    this.#bootstrapping = new Gauge({
      name: "lucent_branch_bootstrapping",
      help: "Whether the branch remains in bootstrap mode",
      labelNames: ["branch"],
      registers,
    });
  }

  recordReconciliation(report: ReconciliationReport): void {
    this.#branchReady.set({ branch: report.branchId }, report.ready ? 1 : 0);
    this.#latestLedger.set({ branch: report.branchId }, Number(report.policy.ledger));
    this.#priceFeedPrice.set({ branch: report.branchId }, Number(report.policy.effectivePrice));
    this.#branchMcr.set(
      { branch: report.branchId },
      Number(report.policy.risk.minimumCollateralRatio),
    );
    if (report.policy.stabilityPoolDeposits !== undefined) {
      this.#stabilityPoolDeposits.set(
        { branch: report.branchId },
        Number(report.policy.stabilityPoolDeposits),
      );
    }
    if (report.policy.mintingDebtAllowed !== undefined) {
      this.#mintingAllowed.set(
        { branch: report.branchId },
        report.policy.mintingDebtAllowed ? 1 : 0,
      );
    }
    if (report.policy.bootstrapping !== undefined) {
      this.#bootstrapping.set({ branch: report.branchId }, report.policy.bootstrapping ? 1 : 0);
    }
    for (const status of COMPATIBILITY_STATUSES) {
      this.#compatibility.set({ branch: report.branchId, status }, 0);
    }
    this.#compatibility.set({ branch: report.branchId, status: report.compatibility }, 1);
    for (const status of TROVE_STATUSES) {
      this.#troves.set(
        { branch: report.branchId, source: "database", status },
        report.troves.filter((trove) => trove.status === status).length,
      );
    }
    this.#troves.set(
      { branch: report.branchId, source: "contract", status: "Active" },
      report.activeTroves,
    );
    this.#candidates.set(
      { branch: report.branchId, kind: "liquidatable" },
      report.liquidatableTroves,
    );
    this.#candidates.set({ branch: report.branchId, kind: "near" }, report.nearLiquidationTroves);
    if (report.kind === "full") {
      this.#lastReconciled.set({ branch: report.branchId }, Date.now() / 1_000);
    }
    this.#reconciliations.inc({
      branch: report.branchId,
      kind: report.kind,
      result: "success",
    });
    this.#recordLiquidationPrices(report);
  }

  recordFailure(branchId: string, kind: "full" | "policy" | "event"): void {
    this.#branchReady.set({ branch: branchId }, 0);
    this.#reconciliations.inc({ branch: branchId, kind, result: "failure" });
  }

  recordRpcStatuses(statuses: RpcEndpointStatus[], role: RpcRole = "read"): void {
    this.rpcRequests.recordThrottle(statuses, role);
    // The health gauge keeps its read-only meaning and labels.
    if (role !== "read") return;
    for (const status of statuses) {
      this.#rpcHealthy.set({ endpoint: endpointLabel(status.url) }, status.healthy ? 1 : 0);
    }
  }

  recordSignerBalance(balanceStroops: bigint): void {
    this.#signerBalance.set(Number(balanceStroops) / 10_000_000);
  }

  recordSignerLease(held: boolean): void {
    this.#signerLease.set(held ? 1 : 0);
  }

  recordLiquidationAttempt(result: string, troves: number): void {
    this.#liquidationAttempts.inc({ result });
    this.#liquidationTroves.inc({ result }, troves);
  }

  recordTransactionFees(inclusion: bigint, resource: bigint, total: bigint): void {
    this.#transactionFee.set({ component: "inclusion" }, Number(inclusion));
    this.#transactionFee.set({ component: "resource" }, Number(resource));
    this.#transactionFee.set({ component: "total" }, Number(total));
  }

  recordFeeCapRejection(): void {
    this.#feeCapRejections.inc();
  }

  recordLiquidationConfirmation(seconds: number): void {
    this.#liquidationConfirmation.observe(seconds);
  }

  recordUnresolved(unresolved: boolean): void {
    this.#unresolved.set(unresolved ? 1 : 0);
  }

  recordEventProgress(branchId: string, checkpoint: bigint, latest: bigint): void {
    this.#eventLag.set(
      { branch: branchId },
      Number(latest > checkpoint ? latest - checkpoint : 0n),
    );
  }

  recordEvents(branchId: string, families: readonly string[], result = "processed"): void {
    const counts = new Map<string, number>();
    for (const family of families) counts.set(family, (counts.get(family) ?? 0) + 1);
    for (const [family, count] of counts) {
      this.#events.inc({ branch: branchId, family, result }, count);
    }
  }

  recordWorkerRestart(branchId: string, reason: string): void {
    this.#workerRestarts.inc({ branch: branchId, reason });
  }

  recordBranchReady(branchId: string, ready: boolean): void {
    this.#branchReady.set({ branch: branchId }, ready ? 1 : 0);
  }

  #recordLiquidationPrices(report: ReconciliationReport): void {
    const previous = this.#priceMetricIds.get(report.branchId) ?? new Set<string>();
    const closest = report.troves
      .filter((trove) => trove.liquidationPrice !== null && trove.entireDebt > 0n)
      .sort((left, right) => {
        const leftDistance =
          left.liquidationPrice === null
            ? 0n
            : left.liquidationPrice > report.policy.effectivePrice
              ? left.liquidationPrice - report.policy.effectivePrice
              : report.policy.effectivePrice - left.liquidationPrice;
        const rightDistance =
          right.liquidationPrice === null
            ? 0n
            : right.liquidationPrice > report.policy.effectivePrice
              ? right.liquidationPrice - report.policy.effectivePrice
              : report.policy.effectivePrice - right.liquidationPrice;
        return leftDistance < rightDistance
          ? -1
          : leftDistance > rightDistance
            ? 1
            : left.id - right.id;
      })
      .slice(0, 10);
    const current = new Set(closest.map((trove) => String(trove.id)));
    for (const id of previous) {
      if (!current.has(id)) this.#liquidationPrice.remove({ branch: report.branchId, id });
    }
    for (const trove of closest) {
      this.#liquidationPrice.set(
        { branch: report.branchId, id: String(trove.id) },
        Number(trove.liquidationPrice),
      );
    }
    this.#priceMetricIds.set(report.branchId, current);
  }
}
