import type { SorobanEvent } from "@subql/types-stellar";

import { InterestBatch } from "../types";
import { asAddress, asBigInt, decodeEvent } from "../decode/scval";
import { branchIdFor, branchIndexOf, ensureBranch, interestBatchId, saveBranch } from "./common";

/**
 * ActivePool / DefaultPool accounting.
 *
 * Each of these events carries the authoritative post-state alongside the
 * delta (`accounted_collateral`, `debt`), so the indexer ASSIGNS the reported
 * balance rather than accumulating deltas. A dropped or replayed event then
 * self-corrects on the next one instead of drifting permanently.
 */

export async function handleActiveCollateralDeposited(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.activeCollateral = asBigInt(decoded.data.accounted_collateral, branch.activeCollateral);
  await saveBranch(branch, decoded);
}

export async function handleActiveCollateralWithdrawn(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.activeCollateral = asBigInt(decoded.data.accounted_collateral, branch.activeCollateral);
  await saveBranch(branch, decoded);
}

/**
 * Aggregate interest accounting, and — since active-pool declares but never
 * publishes `debt/increased|decreased` — the only live signal for
 * `activeDebt`. `recorded_debt` is the pool's checkpointed principal, which
 * can lag `active_pool.debt()`'s fully-accrued figure by the interest and
 * batch fees that accumulate between checkpoints; periodic reconciliation
 * (periodic.ts) corrects that drift against the contract-authoritative view.
 */
export async function handleAggregateDebtUpdated(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.recordedDebt = asBigInt(decoded.data.recorded_debt, branch.recordedDebt);
  branch.weightedDebtSum = asBigInt(decoded.data.weighted_debt_sum, branch.weightedDebtSum);
  branch.activeDebt = branch.recordedDebt;
  await saveBranch(branch, decoded);
}

/** Protocol revenue: interest minted, split between the SP and the router. */
export async function handleAggregateInterestMinted(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.interestMinted += asBigInt(decoded.data.amount);
  branch.stabilityPoolYieldMinted += asBigInt(decoded.data.stability_pool_yield);
  branch.routerMinted += asBigInt(decoded.data.router_amount);
  await saveBranch(branch, decoded);
}

export async function handleBatchFeeMinted(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const manager = asAddress(decoded.topics[2]);
  if (!manager) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const id = interestBatchId(branchIndexOf(branch), manager);
  const batch = await InterestBatch.get(id);
  if (!batch) return;
  batch.feesMinted += asBigInt(decoded.data.amount);
  batch.updatedAtLedger = decoded.ledger;
  await batch.save();
}

export async function handleActivePoolShutdown(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.shutdownAt = asBigInt(decoded.data.shutdown_at);
  await saveBranch(branch, decoded);
}

// --- DefaultPool (redistribution) ----------------------------------------

export async function handleDefaultCollateralReceived(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.defaultCollateral = asBigInt(decoded.data.accounted_collateral, branch.defaultCollateral);
  await saveBranch(branch, decoded);
}

export async function handleDefaultCollateralSent(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.defaultCollateral = asBigInt(decoded.data.accounted_collateral, branch.defaultCollateral);
  await saveBranch(branch, decoded);
}

export async function handleDefaultDebtIncreased(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.defaultDebt = asBigInt(decoded.data.debt, branch.defaultDebt);
  await saveBranch(branch, decoded);
}

export async function handleDefaultDebtDecreased(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.defaultDebt = asBigInt(decoded.data.debt, branch.defaultDebt);
  await saveBranch(branch, decoded);
}
