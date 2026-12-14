import type { SorobanEvent } from "@subql/types-stellar";

import { InterestBatch, InterestDelegate, Trove, TroveEventKind } from "../types";
import {
  asAddress,
  asBigInt,
  asNumber,
  asRecord,
  decodeEvent,
} from "../decode/scval";
import {
  branchIdFor,
  branchIndexOf,
  ensureBranch,
  interestBatchId,
  recordTroveEvent,
  troveEntityId,
} from "./common";

/** `interest/delegate` — data { delegate: Option<InterestDelegate> }. */
export async function handleDelegateChanged(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const troveNumber = asNumber(decoded.topics[2], 0);
  if (troveNumber <= 0) return;

  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const id = troveEntityId(branchIndexOf(branch), troveNumber);
  const delegate = asRecord(decoded.data.delegate);
  const account = asAddress(delegate.account);

  if (!account) {
    // Option::None — the delegation was cleared.
    const existing = await InterestDelegate.get(id);
    if (existing) await InterestDelegate.remove(id);
    return;
  }

  const record = InterestDelegate.create({
    id,
    branchId: branch.id,
    troveId: troveNumber,
    account,
    minimumRate: asBigInt(delegate.minimum_rate),
    maximumRate: asBigInt(delegate.maximum_rate),
    minimumChangePeriod: asBigInt(delegate.minimum_change_period),
    updatedAtLedger: decoded.ledger,
  });
  await record.save();

  const trove = await Trove.get(id);
  if (trove) {
    await recordTroveEvent(decoded, trove, branch, TroveEventKind.DelegateChanged);
  }
}

/** `interest/batch_manager` — a manager registers its rate bounds. */
export async function handleBatchManagerRegistered(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const manager = asAddress(decoded.topics[2]);
  if (!manager) return;

  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const id = interestBatchId(branchIndexOf(branch), manager);
  if (await InterestBatch.get(id)) return;

  const batch = InterestBatch.create({
    id,
    branchId: branch.id,
    manager,
    recordedDebt: 0n,
    collateral: 0n,
    annualInterestRate: 0n,
    annualManagementFee: 0n,
    totalDebtShares: 0n,
    lastDebtUpdateAt: 0n,
    lastRateChangeAt: 0n,
    feesMinted: 0n,
    updatedAtLedger: decoded.ledger,
  });
  await batch.save();
}

/** `interest/batch_parameters` — data { batch: Batch, upfront_fee }. */
export async function handleBatchParametersUpdated(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const manager = asAddress(decoded.topics[2]);
  if (!manager) return;

  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const id = interestBatchId(branchIndexOf(branch), manager);
  const payload = asRecord(decoded.data.batch);

  const batch = InterestBatch.create({
    id,
    branchId: branch.id,
    manager,
    recordedDebt: asBigInt(payload.recorded_debt),
    collateral: asBigInt(payload.collateral),
    annualInterestRate: asBigInt(payload.annual_interest_rate),
    annualManagementFee: asBigInt(payload.annual_management_fee),
    totalDebtShares: asBigInt(payload.total_debt_shares),
    lastDebtUpdateAt: asBigInt(payload.last_debt_update_at),
    lastRateChangeAt: asBigInt(payload.last_rate_change_at),
    feesMinted: (await InterestBatch.get(id))?.feesMinted ?? 0n,
    updatedAtLedger: decoded.ledger,
  });
  await batch.save();
  // Do not rewrite historical troves using an incompletely observed batch.
  // The live reader refreshes batch state once, independent of event history.
}

/**
 * `interest/batch_membership` — a trove joins or leaves a batch.
 *
 * Rate brackets only aggregate unbatched debt, so joining a batch removes the
 * trove's contribution and leaving one restores it.
 */
export async function handleBatchMembershipChanged(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const troveNumber = asNumber(decoded.topics[2], 0);
  if (troveNumber <= 0) return;

  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const branchIndex = branchIndexOf(branch);
  const id = troveEntityId(branchIndex, troveNumber);
  const trove = await Trove.get(id);
  if (!trove) return;

  const oldManager = asAddress(decoded.data.old_manager);
  const newManager = asAddress(decoded.data.new_manager);
  if (oldManager === newManager) return;

  // TroveUpdated owns the complete old -> new bracket transition.

  trove.batchManager = newManager ?? undefined;
  trove.interestBatchId = newManager ? interestBatchId(branchIndex, newManager) : undefined;
  trove.updatedAtLedger = decoded.ledger;
  await trove.save();

  await recordTroveEvent(decoded, trove, branch, TroveEventKind.BatchMembershipChanged, {
    batchManager: newManager,
  });
}
