import { ceilDiv } from "./precision.js";
export const FEE_PERCENTILES = [
  "p10",
  "p20",
  "p30",
  "p40",
  "p50",
  "p60",
  "p70",
  "p80",
  "p90",
  "p95",
  "p99",
] as const;

export type FeePercentile = (typeof FEE_PERCENTILES)[number];

export type FeePolicy = {
  minimumInclusionFee: bigint;
  percentile: FeePercentile | null;
  multiplierBps: bigint;
  flatIncrement: bigint;
  maximumTransactionFee: bigint;
};

export function chooseInclusionFee(policy: FeePolicy, networkPercentileFee: bigint | null): bigint {
  if (policy.minimumInclusionFee < 100n) {
    throw new RangeError("minimum inclusion fee must be at least 100 stroops");
  }
  if (policy.multiplierBps < 10_000n || policy.multiplierBps > 50_000n) {
    throw new RangeError("inclusion fee multiplier must be between 10000 and 50000 bps");
  }
  if (policy.flatIncrement < 0n) throw new RangeError("flat inclusion fee must be non-negative");
  const base =
    networkPercentileFee !== null && networkPercentileFee > policy.minimumInclusionFee
      ? networkPercentileFee
      : policy.minimumInclusionFee;
  return ceilDiv(base * policy.multiplierBps, 10_000n) + policy.flatIncrement;
}

export function assertFeeCap(totalFee: bigint, maximumTransactionFee: bigint): void {
  if (totalFee > maximumTransactionFee) {
    throw new FeeCapExceededError(totalFee, maximumTransactionFee);
  }
}

export class FeeCapExceededError extends Error {
  readonly classification = "fee_cap_exceeded";

  constructor(
    readonly totalFee: bigint,
    readonly maximumFee: bigint,
  ) {
    super(`transaction fee ${totalFee} exceeds configured cap ${maximumFee} stroops`);
    this.name = "FeeCapExceededError";
  }
}
