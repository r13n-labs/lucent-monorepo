import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";

import type { NormalizedBranch } from "../../shared/config/deployment-types.js";
import {
  type LucentPersistentKeySpec,
  type LucentPersistentTarget,
  type LucentPersistentTargetLifecycle,
  type LucentPersistentTargetSource,
  persistentKeySemanticId,
} from "../domain/persistent-target.js";

function positiveU32(value: number, field: string): xdr.ScVal {
  if (!Number.isInteger(value) || value < 1 || value > 0xffff_ffff) {
    throw new RangeError(`${field} must be a positive u32`);
  }
  return nativeToScVal(value, { type: "u32" });
}

function u64(value: bigint, field: string): xdr.ScVal {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError(`${field} must be a u64`);
  }
  return nativeToScVal(value, { type: "u64" });
}

function address(value: string, field: string): xdr.ScVal {
  try {
    return Address.fromString(value).toScVal();
  } catch {
    throw new Error(`${field} must be a valid Soroban address`);
  }
}

function enumValue(name: string, values: xdr.ScVal[]): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), ...values]);
}

export function lucentPersistentKeyScVal(spec: LucentPersistentKeySpec): xdr.ScVal {
  switch (spec.kind) {
    case "trove":
      return enumValue("Trove", [positiveU32(spec.troveId, "troveId")]);
    case "trove_batch":
      return enumValue("Batch", [address(spec.manager, "manager")]);
    case "trove_batch_members":
      return enumValue("BatchMembers", [address(spec.manager, "manager")]);
    case "interest_delegate":
      return enumValue("Delegate", [positiveU32(spec.troveId, "troveId")]);
    case "interest_batch_manager":
      return enumValue("BatchManager", [address(spec.manager, "manager")]);
    case "sorted_node":
      return enumValue("Node", [positiveU32(spec.troveId, "troveId")]);
    case "stability_collateral_sum":
      return enumValue("CollateralSum", [u64(spec.scale, "scale")]);
    case "stability_yield_sum":
      return enumValue("YieldSum", [u64(spec.scale, "scale")]);
    case "stability_deposit":
      return enumValue("Deposit", [address(spec.depositor, "depositor")]);
    case "collateral_surplus_claim":
      return enumValue("Claimable", [address(spec.account, "account")]);
    case "nft_owner":
      return enumValue("Owner", [positiveU32(spec.troveId, "troveId")]);
    case "nft_balance":
      return enumValue("Balance", [address(spec.owner, "owner")]);
  }
}

export function persistentContractId(
  branch: NormalizedBranch,
  spec: LucentPersistentKeySpec,
): string {
  switch (spec.kind) {
    case "trove":
    case "trove_batch":
    case "trove_batch_members":
      return branch.contracts.troveManager;
    case "interest_delegate":
    case "interest_batch_manager":
      return branch.contracts.borrowerOperations;
    case "sorted_node":
      return branch.contracts.sortedTroves;
    case "stability_collateral_sum":
    case "stability_yield_sum":
    case "stability_deposit":
      return branch.contracts.stabilityPool;
    case "collateral_surplus_claim":
      return branch.contracts.collateralSurplusPool;
    case "nft_owner":
    case "nft_balance":
      return branch.contracts.troveNft;
  }
}

export function lucentPersistentLedgerKey(
  branch: NormalizedBranch,
  spec: LucentPersistentKeySpec,
): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(persistentContractId(branch, spec)).toScAddress(),
      key: lucentPersistentKeyScVal(spec),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

function decodedU32(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffff_ffff
    ? value
    : null;
}

function decodedU64(value: unknown): bigint | null {
  return typeof value === "bigint" && value >= 0n && value <= 0xffff_ffff_ffff_ffffn ? value : null;
}

function decodedAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    Address.fromString(value);
    return value;
  } catch {
    return null;
  }
}

export function decodeLucentPersistentLedgerKey(
  branch: NormalizedBranch,
  ledgerKey: xdr.LedgerKey,
): LucentPersistentKeySpec | null {
  if (ledgerKey.switch() !== xdr.LedgerEntryType.contractData()) return null;
  const data = ledgerKey.contractData();
  if (data.durability() !== xdr.ContractDataDurability.persistent()) return null;
  const contractId = Address.fromScAddress(data.contract()).toString();
  const native = scValToNative(data.key()) as unknown;
  if (!Array.isArray(native) || typeof native[0] !== "string") return null;
  const value = native[1];
  const troveId = decodedU32(value);
  const scale = decodedU64(value);
  const address = decodedAddress(value);

  if (contractId === branch.contracts.troveManager) {
    if (native[0] === "Trove" && troveId !== null) return { kind: "trove", troveId };
    if (native[0] === "Batch" && address) return { kind: "trove_batch", manager: address };
    if (native[0] === "BatchMembers" && address) {
      return { kind: "trove_batch_members", manager: address };
    }
  }
  if (contractId === branch.contracts.borrowerOperations) {
    if (native[0] === "Delegate" && troveId !== null) {
      return { kind: "interest_delegate", troveId };
    }
    if (native[0] === "BatchManager" && address) {
      return { kind: "interest_batch_manager", manager: address };
    }
  }
  if (contractId === branch.contracts.sortedTroves && native[0] === "Node" && troveId !== null) {
    return { kind: "sorted_node", troveId };
  }
  if (contractId === branch.contracts.stabilityPool) {
    if (native[0] === "CollateralSum" && scale !== null) {
      return { kind: "stability_collateral_sum", scale };
    }
    if (native[0] === "YieldSum" && scale !== null) {
      return { kind: "stability_yield_sum", scale };
    }
    if (native[0] === "Deposit" && address) {
      return { kind: "stability_deposit", depositor: address };
    }
  }
  if (
    contractId === branch.contracts.collateralSurplusPool &&
    native[0] === "Claimable" &&
    address
  ) {
    return { kind: "collateral_surplus_claim", account: address };
  }
  if (contractId === branch.contracts.troveNft) {
    if (native[0] === "Owner" && troveId !== null) return { kind: "nft_owner", troveId };
    if (native[0] === "Balance" && address) return { kind: "nft_balance", owner: address };
  }
  return null;
}

export function createLucentPersistentTarget(input: {
  branch: NormalizedBranch;
  key: LucentPersistentKeySpec;
  source: LucentPersistentTargetSource;
  lifecycle: LucentPersistentTargetLifecycle;
  proofLedger: bigint;
}): LucentPersistentTarget {
  if (input.proofLedger < 0n) throw new RangeError("proofLedger must be non-negative");
  const contractId = persistentContractId(input.branch, input.key);
  return {
    id: persistentKeySemanticId(input.branch.id, input.key),
    branchId: input.branch.id,
    contractId,
    ledgerKeyXdr: lucentPersistentLedgerKey(input.branch, input.key).toXDR("base64"),
    key: input.key,
    source: input.source,
    lifecycle: input.lifecycle,
    proofLedger: input.proofLedger,
  };
}
