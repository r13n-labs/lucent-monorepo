import type { TroveSnapshot } from "../../shared/domain/trove.js";

function byRatioThenId(left: TroveSnapshot, right: TroveSnapshot): number {
  const leftRatio = left.collateralRatio ?? 0n;
  const rightRatio = right.collateralRatio ?? 0n;
  if (leftRatio !== rightRatio) return leftRatio < rightRatio ? -1 : 1;
  return left.id - right.id;
}

export function orderLiquidationCandidates(troves: readonly TroveSnapshot[]): TroveSnapshot[] {
  return troves.filter((trove) => trove.liquidatable).sort(byRatioThenId);
}

export function nearLiquidationTroves(troves: readonly TroveSnapshot[]): TroveSnapshot[] {
  return troves.filter((trove) => trove.nearLiquidation).sort(byRatioThenId);
}
