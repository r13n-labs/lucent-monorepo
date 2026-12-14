import type { SorobanEvent } from "@subql/types-stellar";

import { CollSurplus } from "../types";
import { asAddress, asBigInt, decodeEvent } from "../decode/scval";
import { branchIdFor, branchIndexOf, ensureBranch } from "./common";

/**
 * Collateral surplus left over after a liquidation, and its later claim.
 *
 * Ebisu's subgraph declared a `CollSurplus` entity but never wrote to it —
 * the EVM contracts emitted no matching event. Lucent emits both
 * `surplus/accounted` and `surplus/claimed`, so this one is actually populated.
 */
async function upsert(
  decoded: ReturnType<typeof decodeEvent>,
  mutate: (record: CollSurplus) => void,
): Promise<void> {
  if (!decoded) return;
  const account = asAddress(decoded.topics[2]);
  if (!account) return;

  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const id = `${branchIndexOf(branch)}:${account}`;
  let record = await CollSurplus.get(id);
  if (!record) {
    record = CollSurplus.create({
      id,
      branchId: branch.id,
      account,
      claimable: 0n,
      claimedCumulative: 0n,
      updatedAtLedger: decoded.ledger,
    });
  }
  mutate(record);
  record.updatedAtLedger = decoded.ledger;
  await record.save();
}

export async function handleSurplusAccounted(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  await upsert(decoded, (record) => {
    // `claimable` is the authoritative post-state for this account.
    record.claimable = asBigInt(decoded?.data.claimable, record.claimable);
  });
}

export async function handleSurplusClaimed(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  await upsert(decoded, (record) => {
    record.claimedCumulative += asBigInt(decoded?.data.amount);
    record.claimable = 0n;
  });
}
