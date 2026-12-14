import { describe, expect, it } from "vitest";

import {
  ceilDiv,
  collateralRatio,
  createTroveSnapshot,
  liquidationPrice,
} from "../src/shared/domain/precision.js";

const MCR = 110_000_000_000_000n;

function snapshot(
  id: number,
  price: bigint,
  status: "Active" | "Zombie" | "ClosedByOwner" = "Active",
) {
  return createTroveSnapshot({
    branchId: "xlm",
    trove: {
      id,
      status,
      entireCollateral: 100n,
      entireDebt: 100n,
      annualInterestRate: 0n,
      updatedAt: 1n,
    },
    price,
    minimumCollateralRatio: MCR,
    warningRatioBps: 11_000n,
    sourceLedger: 1n,
  });
}

describe("precision", () => {
  it("uses floor division for collateral ratio", () => {
    expect(collateralRatio(10n, 3n, 2n)).toBe(6n);
  });

  it("uses ceil division for liquidation price", () => {
    expect(ceilDiv(10n, 3n)).toBe(4n);
    expect(liquidationPrice(3n, 10n, 11n)).toBe(37n);
  });

  it("enforces the strict MCR boundary", () => {
    expect(snapshot(1, MCR).liquidatable).toBe(false);
    expect(snapshot(1, MCR - 1n).liquidatable).toBe(true);
  });

  it("supports zombies and rejects closed troves", () => {
    expect(snapshot(1, MCR - 1n, "Zombie").liquidatable).toBe(true);
    expect(snapshot(1, MCR - 1n, "ClosedByOwner").liquidatable).toBe(false);
  });

  it("rejects invalid signed inputs", () => {
    expect(() => collateralRatio(-1n, 1n, 1n)).toThrow(/non-negative i128/);
    expect(() => ceilDiv(1n, 0n)).toThrow(/positive denominator/);
  });
});
