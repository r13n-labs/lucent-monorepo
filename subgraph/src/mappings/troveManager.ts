import type { SorobanEvent } from "@subql/types-stellar";

import { Trove, TroveEventKind } from "../types";
import {
  asAddress,
  asBigInt,
  asNumber,
  asRecord,
  decodeEvent,
  enumTag,
} from "../decode/scval";
import {
  adjustRateBracket,
  branchIdFor,
  branchIndexOf,
  interestBatchId,
  ensureBorrowerInfo,
  ensureBranch,
  isOpenStatus,
  occupiesSortedList,
  recordTroveEvent,
  saveBranch,
  statusFromTag,
  troveEntityId,
} from "./common";

/**
 * `trove/updated` — the core handler.
 *
 * Lucent emits the ENTIRE `Trove` struct on every change, so the indexed trove
 * is a direct projection of the event and never needs a contract read. The
 * event carries no reason code, so `TroveEvent.kind` is recorded as `Updated`;
 * liquidation and redemption context comes from the BranchManager events in the
 * same transaction.
 *
 * Ownership is deliberately absent here — `Trove` has no owner field on-chain.
 * It is joined from the TroveNFT standard events (see troveNft.ts).
 */
export async function handleTroveUpdated(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;

  const troveStruct = asRecord(decoded.data.trove);
  if (Object.keys(troveStruct).length === 0) {
    logger.warn(`trove/updated with no trove payload at ledger ${decoded.ledger}`);
    return;
  }

  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const branchIndex = branchIndexOf(branch);

  // trove_id is the third topic; fall back to the struct's own id.
  const troveNumber = asNumber(decoded.topics[2], asNumber(troveStruct.id, 0));
  if (troveNumber <= 0) return;

  const id = troveEntityId(branchIndex, troveNumber);
  const previous = await Trove.get(id);

  const status = statusFromTag(enumTag(troveStruct.status, "NonExistent"));
  const collateral = asBigInt(troveStruct.collateral);
  const batchManager = asAddress(troveStruct.batch_manager);
  const rawDebt = asBigInt(troveStruct.debt);
  const rawRate = asBigInt(troveStruct.annual_interest_rate);
  const batchDebtShares = asBigInt(troveStruct.batch_debt_shares);
  // Batch events do not cover every debt mutation. Never turn raw batch
  // placeholders into purported economics. Live BatchObservation supplies them.
  const debt = batchManager ? undefined : rawDebt;
  const rate = batchManager ? undefined : rawRate;
  const createdAt = asBigInt(troveStruct.created_at);
  const wasOpen = previous ? isOpenStatus(previous.status) : false;
  const nowOpen = isOpenStatus(status);

  // This handler owns the entire old/new unbatched bracket transition,
  // including joins/leaves. The membership event must not apply it again.
  if (previous && wasOpen && !previous.batchManager && previous.debt !== undefined && previous.annualInterestRate !== undefined) {
    await adjustRateBracket(branch, previous.annualInterestRate, -previous.debt, -1);
  }
  if (nowOpen && !batchManager) {
    await adjustRateBracket(branch, rawRate, rawDebt, 1);
  }

  const trove = Trove.create({
    id,
    branchId: branch.id,
    troveId: troveNumber,
    owner: previous?.owner,
    status,
    collateral,
    debt,
    stake: asBigInt(troveStruct.stake),
    annualInterestRate: rate,
    batchManager: batchManager ?? undefined,
    batchDebtShares,
    rewardSnapshotCollateral: asBigInt(troveStruct.reward_snapshot_collateral),
    rewardSnapshotDebt: asBigInt(troveStruct.reward_snapshot_debt),
    inSortedList: occupiesSortedList(status),
    createdAt,
    updatedAt: asBigInt(troveStruct.updated_at),
    lastDebtUpdateAt: asBigInt(troveStruct.last_debt_update_at),
    lastRateChangeAt: asBigInt(troveStruct.last_rate_change_at),
    closedAt: nowOpen ? undefined : (previous?.closedAt ?? asBigInt(troveStruct.updated_at)),
    createdAtLedger: previous?.createdAtLedger ?? decoded.ledger,
    updatedAtLedger: decoded.ledger,
    interestBatchId: batchManager ? interestBatchId(branchIndex, batchManager) : undefined,
  });
  await trove.save();

  // Branch open-trove count.
  if (nowOpen !== wasOpen) {
    branch.activeTroveCount = Math.max(0, branch.activeTroveCount + (nowOpen ? 1 : -1));
    await saveBranch(branch, decoded);
  }

  // Borrower counters follow the NFT owner, which may not be known yet on the
  // very first event of a newly opened trove; troveNft.ts reconciles it.
  if (trove.owner && nowOpen !== wasOpen) {
    const info = await ensureBorrowerInfo(trove.owner, decoded.ledger);
    info.activeTroveCount = Math.max(0, info.activeTroveCount + (nowOpen ? 1 : -1));
    info.updatedAtLedger = decoded.ledger;
    await info.save();
  }

  await recordTroveEvent(decoded, trove, branch, TroveEventKind.Updated);
}

/** `trove_manager/initialized` — ensures the branch row exists early. */
export async function handleTroveManagerInitialized(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  await saveBranch(branch, decoded);
}
