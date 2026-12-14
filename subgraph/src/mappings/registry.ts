import type { SorobanEvent } from "@subql/types-stellar";

import { Redemption } from "../types";
import { asAddress, asBigInt, asNumber, asRecord, decodeEvent } from "../decode/scval";
import {
  BRANCH_ROLES,
  branchIdFor,
  ensureBranch,
  registerBranchContract,
  saveBranch,
} from "./common";

/**
 * `branch/activated` — a collateral branch goes live.
 *
 * This is the Soroban analogue of Ebisu's dynamic data-source templates. The
 * branch's contract addresses are recorded so later events route to the right
 * branch. Indexing a *newly* activated branch's events additionally requires a
 * dynamic datasource; the current deployments carry a single native-XLM branch
 * that is present from the manifest, so v1 records the branch and logs when an
 * unmanifested one appears.
 */
export async function handleBranchActivated(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;

  const token = asAddress(decoded.topics[2]);
  if (!token) return;
  const info = asRecord(decoded.data.branch);
  const index = asNumber(decoded.data.index, 0);
  if (!Number.isInteger(index) || index < 0 || index >= 10) throw new Error("Unsupported registry branch index");

  const components: Partial<typeof import("../config").ADDRESSES.contracts> = {};
  for (const role of BRANCH_ROLES) {
    const address = asAddress(info[role]);
    if (!address) throw new Error(`Branch activation missing ${role}`);
    components[role] = address;
  }
  const branch = await ensureBranch(token, { index, contracts: components });
  branch.index = index;

  const troveManager = asAddress(info.trove_manager);
  const troveNft = asAddress(info.trove_nft);
  const stabilityPool = asAddress(info.stability_pool);
  const borrowerOperations = asAddress(info.borrower_operations);
  const activePool = asAddress(info.active_pool);
  const branchManager = asAddress(info.branch_manager);

  if (troveManager) branch.troveManager = troveManager;
  if (troveNft) branch.troveNft = troveNft;
  if (stabilityPool) branch.stabilityPoolAddress = stabilityPool;
  if (borrowerOperations) branch.borrowerOperations = borrowerOperations;
  if (activePool) branch.activePoolAddress = activePool;
  if (branchManager) branch.branchManager = branchManager;

  for (const role of BRANCH_ROLES) {
    await registerBranchContract(components[role]!, token, role);
  }

  await saveBranch(branch, decoded);
  logger.info(`branch/activated index=${index} token=${token}`);
}

/** `redemption/registry` — protocol-level result spanning branches. */
export async function handleRegistryRedemption(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const result = asRecord(decoded.data.result);

  const redemption = Redemption.create({
    id: decoded.eventId || `${decoded.txHash}:${decoded.ledger}`,
    redeemer: asAddress(decoded.topics[2]) ?? "",
    requestedDebt: asBigInt(result.requested_debt),
    redeemedDebt: asBigInt(result.redeemed_debt),
    collateralSent: asBigInt(result.collateral_sent),
    collateralFee: asBigInt(result.collateral_fee),
    iterations: 0,
    allocatedDebt: asBigInt(result.allocated_debt),
    branchesUsed: asNumber(result.branches_used, 0),
    isRegistryLevel: true,
    ledger: decoded.ledger,
    timestamp: decoded.timestamp,
    txHash: decoded.txHash,
  });
  await redemption.save();
}

/** `redemption/base_rate` — decaying protocol redemption base rate (1e14). */
export async function handleBaseRateUpdated(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  branch.baseRate = asBigInt(decoded.data.base_rate, branch.baseRate);
  await saveBranch(branch, decoded);
}

export async function handleBranchMintingPaused(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const token = asAddress(decoded.topics[2]);
  const branch = await ensureBranch(token ?? await branchIdFor(decoded.contractId));
  branch.mintingPaused = true;
  await saveBranch(branch, decoded);
}

export async function handleBranchMintingUnpaused(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const token = asAddress(decoded.topics[2]);
  const branch = await ensureBranch(token ?? await branchIdFor(decoded.contractId));
  branch.mintingPaused = false;
  await saveBranch(branch, decoded);
}
