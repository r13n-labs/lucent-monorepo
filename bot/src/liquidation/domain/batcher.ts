import type { TroveSnapshot } from "../../shared/domain/trove.js";
import { orderLiquidationCandidates } from "./candidate-engine.js";

export function buildLiquidationBatch(
  troves: readonly TroveSnapshot[],
  configuredMaximum: number,
  fastMode = false,
): TroveSnapshot[] {
  if (!Number.isInteger(configuredMaximum) || configuredMaximum < 1 || configuredMaximum > 6) {
    throw new RangeError("liquidation batch maximum must be between 1 and 6");
  }
  const maximum = fastMode ? 1 : configuredMaximum;
  const deduplicated = new Map<number, TroveSnapshot>();
  for (const trove of orderLiquidationCandidates(troves)) {
    if (!deduplicated.has(trove.id)) deduplicated.set(trove.id, trove);
  }
  return [...deduplicated.values()].slice(0, maximum);
}
