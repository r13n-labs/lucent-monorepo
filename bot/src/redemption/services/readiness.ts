import type { RedemptionSnapshot } from "../ports/redemption-reader.js";

export function redemptionExecutionBlockers(
  snapshot: RedemptionSnapshot,
  maximumFee: bigint,
): string[] {
  const reasons = [...snapshot.blockedReasons];
  if (snapshot.ledgerSpan > 1) {
    reasons.push(`redemption snapshot spans ${snapshot.ledgerSpan} ledgers`);
  }
  if (!snapshot.projection || snapshot.projection.redeemedDebt <= 0n) {
    reasons.push("configured redemption projects zero redeemed debt");
  }
  const quotedRates = snapshot.branches
    .map((branch) => branch.redemptionRate)
    .filter((rate): rate is bigint => rate !== null);
  if (quotedRates.length === 0) {
    reasons.push("configured redemption has no quoted fee");
  } else if (quotedRates.some((rate) => rate > maximumFee)) {
    reasons.push("quoted redemption fee exceeds the configured maximum");
  }
  return [...new Set(reasons)];
}
