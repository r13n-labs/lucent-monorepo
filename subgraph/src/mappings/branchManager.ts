import type { SorobanEvent } from "@subql/types-stellar";

import { Liquidation, Redemption } from "../types";
import {
  asAddress,
  asBigInt,
  asBoolean,
  asNumber,
  asRecord,
  decodeEvent,
} from "../decode/scval";
import { branchIdFor, ensureBranch, saveBranch } from "./common";

/**
 * `liquidation/batch` — one row per `batch_liquidate_troves` call, covering up
 * to 6 troves. Per-trove effects arrive separately as trove/updated events.
 */
export async function handleLiquidationBatch(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const totals = asRecord(decoded.data.totals);

  const liquidation = Liquidation.create({
    id: decoded.eventId || `${decoded.txHash}:${decoded.ledger}`,
    branchId: branch.id,
    liquidator: asAddress(decoded.topics[2]) ?? "",
    debtOffset: asBigInt(totals.debt_offset),
    debtRedistributed: asBigInt(totals.debt_redistributed),
    collateralToSp: asBigInt(totals.collateral_to_sp),
    collateralRedistributed: asBigInt(totals.collateral_redistributed),
    collateralSurplus: asBigInt(totals.collateral_surplus),
    collateralCompensation: asBigInt(totals.collateral_compensation),
    trovesLiquidated: asNumber(totals.troves_liquidated, 0),
    price: branch.lastPrice ?? undefined,
    ledger: decoded.ledger,
    timestamp: decoded.timestamp,
    txHash: decoded.txHash,
  });
  await liquidation.save();
}

/** `redemption/processed` — branch-level RedemptionResult. */
export async function handleBranchRedemption(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const result = asRecord(decoded.data.result);

  const redemption = Redemption.create({
    id: decoded.eventId || `${decoded.txHash}:${decoded.ledger}`,
    branchId: branch.id,
    redeemer: asAddress(decoded.topics[2]) ?? "",
    requestedDebt: asBigInt(result.requested_debt),
    redeemedDebt: asBigInt(result.redeemed_debt),
    collateralSent: asBigInt(result.collateral_sent),
    collateralFee: asBigInt(result.collateral_fee),
    iterations: asNumber(result.iterations, 0),
    isRegistryLevel: false,
    ledger: decoded.ledger,
    timestamp: decoded.timestamp,
    txHash: decoded.txHash,
  });
  await redemption.save();
}

/** `risk/executed` — a timelocked risk-parameter change took effect. */
export async function handleRiskExecuted(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const p = asRecord(decoded.data.parameters);

  branch.minimumCollateralRatio = asBigInt(p.minimum_collateral_ratio, branch.minimumCollateralRatio);
  branch.criticalCollateralRatio = asBigInt(p.critical_collateral_ratio, branch.criticalCollateralRatio);
  branch.shutdownCollateralRatio = asBigInt(p.shutdown_collateral_ratio, branch.shutdownCollateralRatio);
  branch.batchCollateralRatioBuffer = asBigInt(
    p.batch_collateral_ratio_buffer,
    branch.batchCollateralRatioBuffer,
  );
  branch.minimumDebt = asBigInt(p.minimum_debt, branch.minimumDebt);
  branch.debtCap = asBigInt(p.debt_cap, branch.debtCap);
  branch.minimumAnnualInterestRate = asBigInt(
    p.minimum_annual_interest_rate,
    branch.minimumAnnualInterestRate,
  );
  branch.maximumAnnualInterestRate = asBigInt(
    p.maximum_annual_interest_rate,
    branch.maximumAnnualInterestRate,
  );
  branch.maximumAnnualBatchFee = asBigInt(p.maximum_annual_batch_fee, branch.maximumAnnualBatchFee);
  branch.stabilityPoolYieldSplit = asBigInt(
    p.stability_pool_yield_split,
    branch.stabilityPoolYieldSplit,
  );
  branch.liquidationPenaltySp = asBigInt(p.liquidation_penalty_sp, branch.liquidationPenaltySp);
  branch.liquidationPenaltyRedist = asBigInt(
    p.liquidation_penalty_redist,
    branch.liquidationPenaltyRedist,
  );
  branch.minimumStabilityPoolBalance = asBigInt(
    p.minimum_stability_pool_balance,
    branch.minimumStabilityPoolBalance,
  );
  branch.urgentRedemptionBonus = asBigInt(p.urgent_redemption_bonus, branch.urgentRedemptionBonus);
  branch.redemptionFeeFloor = asBigInt(p.redemption_fee_floor, branch.redemptionFeeFloor);
  await saveBranch(branch, decoded);
}

export async function handleBranchShutdown(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.shutdownAt = asBigInt(decoded.data.timestamp);
  await saveBranch(branch, decoded);
}

export async function handlePriceFeedFailureShutdown(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.shutdownAt = asBigInt(decoded.data.timestamp);
  branch.shutdownPrice = asBigInt(decoded.data.shutdown_price);
  await saveBranch(branch, decoded);
}

export async function handleMintingPauseChanged(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.mintingPaused = asBoolean(decoded.data.paused, branch.mintingPaused);
  await saveBranch(branch, decoded);
}

export async function handleBootstrapCompleted(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.bootstrapped = true;
  await saveBranch(branch, decoded);
}
