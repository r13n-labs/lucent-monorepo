import { describe, expect, it } from "vitest";

import { BotMetrics } from "../src/liquidation/observability/metrics.js";
import type { ReconciliationReport } from "../src/liquidation/services/reconciler.js";
import { createTroveSnapshot } from "../src/shared/domain/precision.js";
import { policy } from "./helpers.js";

function makeReport(count: number): ReconciliationReport {
  const troves = Array.from({ length: count }, (_, index) =>
    createTroveSnapshot({
      branchId: "xlm",
      trove: {
        id: index + 1,
        status: "Active",
        entireCollateral: BigInt(100 + index),
        entireDebt: 100n,
        annualInterestRate: 1n,
        updatedAt: 1n,
      },
      price: policy.effectivePrice,
      minimumCollateralRatio: policy.risk.minimumCollateralRatio,
      warningRatioBps: 11_000n,
      sourceLedger: policy.ledger,
    }),
  );
  return {
    kind: "full",
    branchId: "xlm",
    policy: { ...policy, activeCount: BigInt(count), stabilityPoolDeposits: 50n },
    compatibility: "read-compatible",
    compatibilityReasons: [],
    troves,
    activeTroves: count,
    zombieTroves: 0,
    liquidatableTroves: troves.filter((trove) => trove.liquidatable).length,
    nearLiquidationTroves: troves.filter((trove) => trove.nearLiquidation).length,
    ready: true,
    reconciledAt: new Date().toISOString(),
  };
}

describe("Phase 3 metrics", () => {
  it("bounds per-trove labels and reports source counts, event lag, and restarts", async () => {
    const metrics = new BotMetrics("local");
    metrics.recordReconciliation(makeReport(12));
    metrics.recordEventProgress("xlm", 120n, 123n);
    metrics.recordWorkerRestart("xlm", "rpc");
    let output = await metrics.registry.metrics();

    expect(output).toContain('lucent_troves{branch="xlm",source="database",status="Active"} 12');
    expect(output).toContain('lucent_troves{branch="xlm",source="contract",status="Active"} 12');
    expect(output).toContain('lucent_event_lag_ledgers{branch="xlm"} 3');
    expect(output).toContain('lucent_worker_restarts_total{branch="xlm",reason="rpc"} 1');
    expect(
      output.split("\n").filter((line) => line.startsWith("lucent_trove_liquidation_price{"))
        .length,
    ).toBe(10);

    metrics.recordReconciliation(makeReport(1));
    output = await metrics.registry.metrics();
    expect(
      output.split("\n").filter((line) => line.startsWith("lucent_trove_liquidation_price{"))
        .length,
    ).toBe(1);
  });
});
