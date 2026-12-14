import type { SorobanEvent } from "@subql/types-stellar";

import { Trove, TroveEventKind, TroveStatus } from "../types";
import { asAddress, asNumber, decodeEvent } from "../decode/scval";
import {
  branchIdFor,
  branchIndexOf,
  ensureBorrowerInfo,
  ensureBranch,
  isOpenStatus,
  recordTroveEvent,
  troveEntityId,
} from "./common";

/**
 * TroveNFT ownership, from the standard `stellar_tokens::non_fungible` events.
 *
 * `#[contractevent]` without explicit topics derives one topic from the
 * snake_cased struct name (soroban-sdk-macros derive_event.rs), so these arrive
 * as:
 *
 *   transfer  topics ["transfer", from, to]   data { token_id }
 *   mint      topics ["mint", to]             data { token_id }
 *   burn      topics ["burn", from]           data { token_id }
 *
 * The datasource filters only on contractId and routes here, so new standard
 * events (approve, approve_for_all) are ignored rather than mis-parsed.
 *
 * Phase 11: "Join TroveNFT.owner_of(trove_id) with TroveManager's economic
 * state rather than expecting an owner field in Trove."
 */
export async function handleTroveNftEvent(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;

  const kind = String(decoded.topics[0] ?? "");
  if (kind !== "transfer" && kind !== "mint" && kind !== "burn") return;

  const tokenId = asNumber(decoded.data.token_id, 0);
  if (tokenId <= 0) return;

  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const id = troveEntityId(branchIndexOf(branch), tokenId);
  let trove = await Trove.get(id);
  if (!trove) {
    // The contract mints the NFT before publishing trove/updated in the same
    // transaction (trove-manager/src/mutations.rs: mint call precedes
    // TroveUpdated.publish). Without a stub row here, handleTroveUpdated's
    // `owner: previous?.owner` finds nothing and the trove is permanently
    // ownerless unless it is later transferred. Seed a placeholder that
    // handleTroveUpdated fully overwrites moments later, preserving only
    // `owner` and `createdAtLedger` via its existing `previous?.` reads.
    if (kind !== "mint") {
      logger.warn(`TroveNFT ${kind} for unknown trove ${id}; no stub to update`);
      return;
    }
    const owner = asAddress(decoded.topics[1]);
    trove = Trove.create({
      id,
      branchId: branch.id,
      troveId: tokenId,
      owner: owner ?? undefined,
      status: TroveStatus.NonExistent,
      collateral: 0n,
      debt: 0n,
      stake: 0n,
      annualInterestRate: 0n,
      batchDebtShares: 0n,
      rewardSnapshotCollateral: 0n,
      rewardSnapshotDebt: 0n,
      inSortedList: false,
      createdAt: 0n,
      updatedAt: 0n,
      lastDebtUpdateAt: 0n,
      lastRateChangeAt: 0n,
      createdAtLedger: decoded.ledger,
      updatedAtLedger: decoded.ledger,
    });
    await trove.save();
    if (owner) {
      const info = await ensureBorrowerInfo(owner, decoded.ledger);
      info.troveCount += 1;
      info.updatedAtLedger = decoded.ledger;
      await info.save();
    }
    return;
  }

  const previousOwner = trove.owner ?? null;
  let nextOwner: string | null = previousOwner;

  if (kind === "mint") {
    nextOwner = asAddress(decoded.topics[1]);
  } else if (kind === "transfer") {
    nextOwner = asAddress(decoded.topics[2]);
  } else {
    nextOwner = null; // burn: the trove is closed, ownership ends
  }

  if (nextOwner === previousOwner) return;

  const counts = isOpenStatus(trove.status) ? 1 : 0;

  if (previousOwner) {
    const info = await ensureBorrowerInfo(previousOwner, decoded.ledger);
    info.troveCount = Math.max(0, info.troveCount - 1);
    info.activeTroveCount = Math.max(0, info.activeTroveCount - counts);
    info.updatedAtLedger = decoded.ledger;
    await info.save();
  }

  if (nextOwner) {
    const info = await ensureBorrowerInfo(nextOwner, decoded.ledger);
    info.troveCount += 1;
    info.activeTroveCount += counts;
    info.updatedAtLedger = decoded.ledger;
    await info.save();
  }

  trove.owner = nextOwner ?? undefined;
  trove.updatedAtLedger = decoded.ledger;
  await trove.save();

  await recordTroveEvent(decoded, trove, branch, TroveEventKind.OwnerChanged, {
    owner: nextOwner,
  });
}
