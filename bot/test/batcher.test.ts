import { describe, expect, it } from "vitest";

import { buildLiquidationBatch } from "../src/liquidation/domain/batcher.js";
import type { TroveSnapshot } from "../src/shared/domain/trove.js";

function candidate(id: number, ratio: bigint, liquidatable = true): TroveSnapshot {
  return {
    branchId: "xlm",
    id,
    status: "Active",
    entireCollateral: 1n,
    entireDebt: 1n,
    annualInterestRate: 0n,
    updatedAt: 1n,
    collateralRatio: ratio,
    liquidationPrice: 1n,
    liquidatable,
    nearLiquidation: true,
    sourceLedger: 1n,
    observedAt: "2026-09-06T00:00:00.000Z",
  };
}

describe("liquidation batcher", () => {
  it("deduplicates, orders by risk, and caps Lucent batches at six", () => {
    const result = buildLiquidationBatch(
      [candidate(3, 30n), candidate(2, 20n), candidate(2, 20n), candidate(1, 10n)],
      6,
    );
    expect(result.map((trove) => trove.id)).toEqual([1, 2, 3]);
  });

  it("uses a one-trove batch in local fast mode", () => {
    expect(buildLiquidationBatch([candidate(2, 20n), candidate(1, 10n)], 6, true)[0]?.id).toBe(1);
  });

  it("rejects a configured maximum outside Lucent's contract bound", () => {
    expect(() => buildLiquidationBatch([], 7)).toThrow(/between 1 and 6/);
  });
});
