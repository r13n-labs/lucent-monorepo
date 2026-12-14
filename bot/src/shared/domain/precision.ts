import type { LatestTrove, TroveSnapshot } from "./trove.js";

export const I128_MAX = (1n << 127n) - 1n;

export function assertNonNegativeI128(value: bigint, field: string): void {
  if (value < 0n || value > I128_MAX) {
    throw new RangeError(`${field} must be a non-negative i128`);
  }
}

export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n || denominator <= 0n) {
    throw new RangeError("ceilDiv requires a non-negative numerator and positive denominator");
  }
  return numerator === 0n ? 0n : (numerator + denominator - 1n) / denominator;
}

export function collateralRatio(collateral: bigint, debt: bigint, price: bigint): bigint | null {
  assertNonNegativeI128(collateral, "collateral");
  assertNonNegativeI128(debt, "debt");
  assertNonNegativeI128(price, "price");
  if (debt === 0n) return null;
  return (collateral * price) / debt;
}

export function liquidationPrice(
  collateral: bigint,
  debt: bigint,
  minimumCollateralRatio: bigint,
): bigint | null {
  assertNonNegativeI128(collateral, "collateral");
  assertNonNegativeI128(debt, "debt");
  assertNonNegativeI128(minimumCollateralRatio, "minimumCollateralRatio");
  if (collateral === 0n || debt === 0n) return null;
  return ceilDiv(debt * minimumCollateralRatio, collateral);
}

export function createTroveSnapshot(input: {
  branchId: string;
  trove: LatestTrove;
  price: bigint;
  minimumCollateralRatio: bigint;
  warningRatioBps: bigint;
  sourceLedger: bigint;
  observedAt?: string;
}): TroveSnapshot {
  const ratio = collateralRatio(input.trove.entireCollateral, input.trove.entireDebt, input.price);
  const open = input.trove.status === "Active" || input.trove.status === "Zombie";
  const hasValue = input.trove.entireCollateral > 0n && input.trove.entireDebt > 0n;
  const warningBoundary = (input.minimumCollateralRatio * input.warningRatioBps) / 10_000n;

  return {
    ...input.trove,
    branchId: input.branchId,
    collateralRatio: ratio,
    liquidationPrice: liquidationPrice(
      input.trove.entireCollateral,
      input.trove.entireDebt,
      input.minimumCollateralRatio,
    ),
    liquidatable: open && hasValue && ratio !== null && ratio < input.minimumCollateralRatio,
    nearLiquidation: open && hasValue && ratio !== null && ratio < warningBoundary,
    sourceLedger: input.sourceLedger,
    observedAt: input.observedAt ?? new Date().toISOString(),
  };
}
