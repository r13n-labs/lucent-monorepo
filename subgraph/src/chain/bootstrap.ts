import { ADDRESSES, HISTORY_MODE, PRIMARY_BRANCH_ID } from "../config";
import { BatchObservation, Branch, IndexerState, ProtocolStat, RefreshRequest, SortedTroveNode, TroveObservation, TroveStatus } from "../types";
import { asBigInt, enumTag } from "../decode/scval";
import { isOpenStatus, registerBranchContract, statusFromTag } from "../mappings/common";
import { address, sampleView, u32 } from "./views";
import { checkedU32, entryValue, enumKey, instanceKey, readEntries } from "./storage";
import { AccountRead, sampleAccountViews } from "./accounts";

// 32 troves + owners + nodes + distinct batches remain below 200 keys.
export const PAGE_SIZE = 32;

export async function indexerState(ledger: number, branchId = PRIMARY_BRANCH_ID): Promise<IndexerState> {
  const id = branchId === PRIMARY_BRANCH_ID ? "global" : `branch:${branchId}`;
  const historyMode = branchId === PRIMARY_BRANCH_ID ? HISTORY_MODE : "partialHistory";
  const fingerprint = ADDRESSES.fingerprint ?? ADDRESSES.assets.nativeXlmSac;
  const existing = await IndexerState.get(id);
  if (existing) {
    if (existing.fingerprint !== fingerprint || existing.historyMode !== historyMode) throw new Error("Deployment identity changed: use a clean SubQuery schema");
    return existing;
  }
  return IndexerState.create({ id, fingerprint, historyMode,
    historyStartLedger: ADDRESSES.startBlock, indexedLedger: ledger - 1, nextScanId: 1,
    upperTroveId: 0, discoveryComplete: false, nextAttemptAt: new Date(0), failures: 0 });
}

/** Live-only discovery. Never seeds event projections or borrower counters. */
export async function bootstrapIfNeeded(ledger: number, branch?: Branch): Promise<void> {
  const branchId = branch?.id ?? PRIMARY_BRANCH_ID;
  const branchIndex = branch?.index ?? 0;
  const state = await indexerState(ledger, branchId);
  state.indexedLedger = ledger - 1;
  if (Date.now() < state.nextAttemptAt.getTime()) return;
  const deadline = Date.now() + 8000;
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Error("Live discovery time budget exhausted");
    return ms;
  };
  const c = branch ? { ...ADDRESSES.contracts, trove_manager: branch.troveManager,
    trove_nft: branch.troveNft, sorted_troves: branch.sortedTroves ?? "",
    borrower_operations: branch.borrowerOperations, stability_pool: branch.stabilityPoolAddress } : ADDRESSES.contracts;
  try {
    if (!c.sorted_troves && branch) {
      const roles = (await sampleView(branch.branchManager, "roles", [], remaining())).value as Record<string, unknown>;
      // Historical branch-role records retain their original ABI field.
      roles.price_feed ??= roles.price_oracle;
      for (const [field, role] of [["sorted_troves", "sorted_troves"], ["default_pool", "default_pool"],
        ["collateral_surplus_pool", "coll_surplus_pool"], ["price_feed", "price_feed"]]) {
        if (typeof roles[field] !== "string") throw new Error(`Missing branch role ${field}`);
        await registerBranchContract(roles[field] as string, branch.id, role);
      }
      c.sorted_troves = roles.sorted_troves as string;
      branch.sortedTroves = c.sorted_troves; await branch.save();
    }
    const tmKey = instanceKey(c.trove_manager), sortedKey = instanceKey(c.sorted_troves);
    const instances = await readEntries([tmKey, sortedKey], remaining());
    const tm = entryValue(instances.values, tmKey), sorted = entryValue(instances.values, sortedKey);
    // Exactly the layout pinned for this deployment (src/config/storage-layouts.ts).
    // Added branches come from the same release, so they must match it too.
    const expected = ADDRESSES.storageVersions;
    if (Number(tm?.StorageVersion) !== expected.trove_manager || Number(sorted?.StorageVersion) !== expected.sorted_troves) {
      throw new Error(`Unsupported or archived TroveManager/SortedTroves instance storage (versions ${tm?.StorageVersion}/${sorted?.StorageVersion}, expected ${expected.trove_manager}/${expected.sorted_troves})`);
    }
    const upper = checkedU32(tm.NextTroveId) - 1;
    if (upper < state.upperTroveId) throw new Error("Allocated range decreased: network reset or deployment mismatch");
    if (upper > state.upperTroveId) state.discoveryComplete = false;
    state.upperTroveId = upper;
    if (state.nextScanId > upper) state.nextScanId = 1;
    const pending = await RefreshRequest.getByFields([["branchId", "=", branchId], ["pending", "=", true]], { limit: 8 });
    const scan = Array.from({ length: Math.min(PAGE_SIZE - pending.length, Math.max(0, upper - state.nextScanId + 1)) }, (_, i) => state.nextScanId + i);
    const ids = [...new Set([...pending.map(p => p.troveId), ...scan])];
    const keys = ids.flatMap(id => [enumKey(c.trove_manager, "Trove", u32(id)), enumKey(c.trove_nft, "Owner", u32(id)), enumKey(c.sorted_troves, "Node", u32(id))]);
    let result = keys.length ? await readEntries(keys, remaining()) : instances;
    const managers = [...new Set(ids.map(id => entryValue(result.values, enumKey(c.trove_manager, "Trove", u32(id)))?.batch_manager).filter((v): v is string => typeof v === "string"))];
    // Re-read the troves and owners WITH their batches so each published row
    // has coherent state at one actual RPC ledger, not across two responses.
    if (managers.length) result = await readEntries([...keys, ...managers.map(m => enumKey(c.trove_manager, "Batch", address(m)))], remaining());
    const now = new Date();
    const accountTasks = new Map<string, AccountRead>();
    for (const id of ids) {
      const raw = entryValue(result.values, enumKey(c.trove_manager, "Trove", u32(id)));
      if (!raw) throw new Error(`Allocated trove ${id} missing/archived; discovery incomplete`);
      const status = statusFromTag(enumTag(raw.status, "NonExistent"));
      if (status === TroveStatus.NonExistent) throw new Error(`Unreadable allocated trove ${id}`);
      const owner = entryValue(result.values, enumKey(c.trove_nft, "Owner", u32(id)));
      if (isOpenStatus(status) && typeof owner !== "string") throw new Error(`Open trove ${id} has no readable NFT owner`);
      if (isOpenStatus(status)) {
        accountTasks.set(`owner:${owner}`, { contract: c.stability_pool, method: "depositor", argument: owner, args: [address(owner)] });
        accountTasks.set(`delegate:${id}`, { contract: c.borrower_operations, method: "interest_delegate", argument: String(id), args: [u32(id)] });
      }
      const manager = typeof raw.batch_manager === "string" ? raw.batch_manager : undefined;
      let debt = asBigInt(raw.debt), rate = asBigInt(raw.annual_interest_rate);
      if (manager && isOpenStatus(status)) {
        const batch = entryValue(result.values, enumKey(c.trove_manager, "Batch", address(manager)));
        if (!batch || asBigInt(batch.total_debt_shares) <= 0n) throw new Error(`Missing/changed batch for trove ${id}; retry page`);
        debt = asBigInt(batch.recorded_debt) * asBigInt(raw.batch_debt_shares) / asBigInt(batch.total_debt_shares);
        rate = asBigInt(batch.annual_interest_rate);
        await BatchObservation.create({ id: `${branchIndex}:${manager}`, branchId, manager,
          recordedDebt: asBigInt(batch.recorded_debt), totalDebtShares: asBigInt(batch.total_debt_shares),
          annualInterestRate: rate, observedLedger: result.ledger, observedAt: now }).save();
      }
      await TroveObservation.create({ id: `${branchIndex}:${id}`, branchId, troveId: id,
        status, owner: isOpenStatus(status) ? owner : undefined, collateral: asBigInt(raw.collateral),
        recordedDebt: debt, annualInterestRate: rate, batchManager: manager, observedLedger: result.ledger, observedAt: now }).save();
      const node = entryValue(result.values, enumKey(c.sorted_troves, "Node", u32(id)));
      if (status === TroveStatus.Active && !node) throw new Error(`Active trove ${id} has no readable sorted node`);
      if (node && status === TroveStatus.Active) await SortedTroveNode.create({ id: `${branchIndex}:${id}`, branchId, troveId: id,
        annualInterestRate: asBigInt(node.annual_rate), previousId: node.previous == null ? undefined : checkedU32(node.previous),
        nextId: node.next == null ? undefined : checkedU32(node.next), observedLedger: result.ledger, observedAt: now }).save();
      else await SortedTroveNode.remove(`${branchIndex}:${id}`);
      await RefreshRequest.remove(`${branchIndex}:${id}`);
    }
    state.nextScanId += scan.length;
    if (state.nextScanId > upper) state.discoveryComplete = true;
    state.failures = 0; state.lastError = undefined; state.lastSuccessfulReadAt = now; state.nextAttemptAt = now;
    const stat = branchId === PRIMARY_BRANCH_ID ? await ProtocolStat.get("global") : undefined;
    if (stat) { stat.indexerBootstrapped = state.discoveryComplete; await stat.save(); }
    // A separate small budget within this pass. These optional samples carry
    // their own ledger and do not affect the core discovery-complete flag.
    await sampleAccountViews([...accountTasks.values()], ledger, Math.min(deadline, Date.now() + 3000));
  } catch (error) {
    state.discoveryComplete = false; state.failures += 1; state.lastError = String(error).slice(0, 1500);
    // Capped well inside the frontend's 5-minute freshness window
    // (frontend/src/adapters/indexer.ts isFresh), so one RPC blip does not
    // make the indexer look stale for longer than the outage itself.
    state.nextAttemptAt = new Date(Date.now() + Math.min(60_000, 10_000 * 2 ** Math.min(state.failures - 1, 5)));
    logger.error(`Live discovery deferred: ${state.lastError}`);
  }
  await state.save();
}
