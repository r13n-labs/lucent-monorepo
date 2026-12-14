import { ceilDiv as divideCeil } from "../../shared/domain/precision.js";
import type { RedemptionResult } from "../ports/redemption-executor.js";
import type { RedemptionSnapshot } from "../ports/redemption-reader.js";
import { redemptionExecutionBlockers } from "../services/readiness.js";
import { RATE_SCALE } from "./routing.js";

export type RedemptionPolicyConfig = {
  maximumFee: bigint;
  maximumSnapshotAgeMs: number;
  inventoryCostBps: bigint;
  minimumProfitBaseUnits: bigint;
  minimumCollateralOutputBaseUnits: bigint;
  minimumStarUsdReserveBaseUnits: bigint;
  cooldownMs: number;
  nativeCollateralSac: string;
};

export type RedemptionPolicyInput = {
  snapshot: RedemptionSnapshot;
  result?: Pick<RedemptionResult, "redeemedDebt" | "collateralSent">;
  totalTransactionFeeStroops?: bigint;
  starUsdBalance?: bigint;
  lastConfirmedAt?: string | null;
  nowMs?: number;
};

export type RedemptionPolicyDecision = {
  ready: boolean;
  blockers: string[];
  targetBranchId: string | null;
  targetPrice: bigint | null;
  redeemedDebt: bigint;
  collateralOutput: bigint;
  collateralValue: bigint | null;
  inventoryCost: bigint;
  transactionFeeValue: bigint | null;
  expectedProfit: bigint | null;
  profitIncludesExactTransactionFee: boolean;
  nextEligibleAt: string | null;
};

export function evaluateRedemptionPolicy(
  config: RedemptionPolicyConfig,
  input: RedemptionPolicyInput,
): RedemptionPolicyDecision {
  const nowMs = input.nowMs ?? Date.now();
  const blockers = redemptionExecutionBlockers(input.snapshot, config.maximumFee);
  const observedAtMs = Date.parse(input.snapshot.observedAt);
  if (!Number.isFinite(observedAtMs)) {
    blockers.push("redemption quote has an invalid observation time");
  } else if (observedAtMs > nowMs + 5_000) {
    blockers.push("redemption quote observation time is in the future");
  } else if (nowMs - observedAtMs > config.maximumSnapshotAgeMs) {
    blockers.push("redemption quote is stale");
  }

  const projection = input.result ?? input.snapshot.projection;
  const redeemedDebt = projection?.redeemedDebt ?? 0n;
  const collateralOutput = projection?.collateralSent ?? 0n;
  if (collateralOutput < config.minimumCollateralOutputBaseUnits) {
    blockers.push("projected collateral output is below the configured minimum");
  }

  const targetBranchId = input.snapshot.projection?.targetBranchId ?? null;
  const targetBranch = input.snapshot.branches.find((branch) => branch.id === targetBranchId);
  let targetPrice: bigint | null = targetBranch?.price ?? null;
  if (!targetBranch) {
    blockers.push("redemption quote has no target branch for valuation");
  } else if (targetBranch.token !== config.nativeCollateralSac) {
    blockers.push("automated profitability currently supports only native XLM collateral");
    targetPrice = null;
  } else if (targetBranch.price <= 0n) {
    blockers.push("redemption target price is not positive");
    targetPrice = null;
  }

  if (
    input.starUsdBalance !== undefined &&
    input.starUsdBalance - redeemedDebt < config.minimumStarUsdReserveBaseUnits
  ) {
    blockers.push("starUSD inventory would fall below the configured reserve");
  }

  let nextEligibleAt: string | null = null;
  if (input.lastConfirmedAt) {
    const confirmedAtMs = Date.parse(input.lastConfirmedAt);
    if (!Number.isFinite(confirmedAtMs)) {
      blockers.push("last confirmed redemption has an invalid completion time");
    } else {
      const eligibleAtMs = confirmedAtMs + config.cooldownMs;
      nextEligibleAt = new Date(eligibleAtMs).toISOString();
      if (nowMs < eligibleAtMs) blockers.push("redemption cooldown is active");
    }
  }

  // Revenue is rounded down and costs are rounded up so one base unit can never turn a marginal
  // policy decision from reject into approve.
  const inventoryCost = divideCeil(redeemedDebt * config.inventoryCostBps, 10_000n);
  const collateralValue =
    targetPrice === null ? null : (collateralOutput * targetPrice) / RATE_SCALE;
  const transactionFeeValue =
    targetPrice === null || input.totalTransactionFeeStroops === undefined
      ? null
      : divideCeil(input.totalTransactionFeeStroops * targetPrice, RATE_SCALE);
  const expectedProfit =
    collateralValue === null ? null : collateralValue - inventoryCost - (transactionFeeValue ?? 0n);
  if (expectedProfit === null) {
    blockers.push("redemption profit could not be valued");
  } else if (expectedProfit < config.minimumProfitBaseUnits) {
    blockers.push("projected redemption profit is below the configured minimum");
  }

  return {
    ready: blockers.length === 0,
    blockers: [...new Set(blockers)],
    targetBranchId,
    targetPrice,
    redeemedDebt,
    collateralOutput,
    collateralValue,
    inventoryCost,
    transactionFeeValue,
    expectedProfit,
    profitIncludesExactTransactionFee: input.totalTransactionFeeStroops !== undefined,
    nextEligibleAt,
  };
}
