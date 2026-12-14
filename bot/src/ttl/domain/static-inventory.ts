import { Contract, xdr } from "@stellar/stellar-sdk";

import type { NormalizedDeployment } from "../../shared/config/deployment-types.js";
import type { TtlTarget } from "./ttl-target.js";

type ContractDescriptor = {
  contractId: string;
  role: string;
  branchId: string | null;
  expectedWasmHash: string | null;
  asset: boolean;
};

export type StaticTtlInventory = {
  complete: boolean;
  blockers: string[];
  instanceTargets: TtlTarget[];
  expectedCodeTargets: TtlTarget[];
};

const BRANCH_CONTRACT_ROLES = [
  "branchManager",
  "troveManager",
  "sortedTroves",
  "priceFeed",
  "activePool",
  "defaultPool",
  "collateralSurplusPool",
  "stabilityPool",
  "borrowerOperations",
  "collateralRegistry",
  "starUsdController",
  "troveNft",
] as const;

function codeLedgerKey(hash: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: xdr.Hash.fromXDR(Buffer.from(hash, "hex"), "raw") }),
  );
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

export function buildStaticTtlInventory(deployment: NormalizedDeployment): StaticTtlInventory {
  const descriptors: ContractDescriptor[] = [];
  for (const branch of deployment.branches) {
    for (const role of BRANCH_CONTRACT_ROLES) {
      descriptors.push({
        contractId: branch.contracts[role],
        role,
        branchId: branch.id,
        expectedWasmHash: branch.artifactHashes[role] ?? null,
        asset: false,
      });
    }
    // Wallet reads of token_uri are simulations and never extend its TTL.
    if (branch.contracts.troveNftRenderer) {
      descriptors.push({
        contractId: branch.contracts.troveNftRenderer,
        role: "troveNftRenderer",
        branchId: branch.id,
        expectedWasmHash: branch.artifactHashes.troveNftRenderer ?? null,
        asset: false,
      });
    }
    descriptors.push({
      contractId: branch.collateralSac,
      role: "collateralSac",
      branchId: branch.id,
      expectedWasmHash: null,
      asset: true,
    });
  }
  if (deployment.branchRegistrationCoordinator) {
    descriptors.push({
      contractId: deployment.branchRegistrationCoordinator,
      role: "branchRegistrationCoordinator",
      branchId: null,
      expectedWasmHash: deployment.branchRegistrationCoordinatorWasmHash ?? null,
      asset: false,
    });
  }
  descriptors.push(
    {
      contractId: deployment.nativeXlmSac,
      role: "nativeXlmSac",
      branchId: null,
      expectedWasmHash: null,
      asset: true,
    },
    {
      contractId: deployment.starUsd.sac,
      role: "starUsdSac",
      branchId: null,
      expectedWasmHash: null,
      asset: true,
    },
  );

  const blockers: string[] = [];
  if (!deployment.branchRegistrationCoordinator) {
    blockers.push("deployment manifest omits branch_registration_coordinator");
  }
  const byContract = new Map<string, ContractDescriptor[]>();
  for (const descriptor of descriptors) {
    const group = byContract.get(descriptor.contractId) ?? [];
    group.push(descriptor);
    byContract.set(descriptor.contractId, group);
  }

  const instanceTargets = [...byContract.entries()]
    .map(([contractId, group]): TtlTarget => {
      const expectedHashes = sortedUnique(
        group.flatMap((item) => (item.expectedWasmHash ? [item.expectedWasmHash] : [])),
      );
      if (expectedHashes.length > 1) {
        blockers.push(`contract ${contractId} has conflicting expected Wasm hashes`);
      }
      const allAssets = group.every((item) => item.asset);
      const anyAssets = group.some((item) => item.asset);
      if (anyAssets && !allAssets) {
        blockers.push(`contract ${contractId} is configured as both a SAC and a Wasm contract`);
      }
      return {
        id: `instance:${contractId}`,
        kind: allAssets ? "asset_instance" : "contract_instance",
        ledgerKeyXdr: new Contract(contractId).getFootprint().toXDR("base64"),
        contractId,
        wasmHash: null,
        roles: sortedUnique(group.map((item) => item.role)),
        branchIds: sortedUnique(
          group.flatMap((item) => (item.branchId === null ? [] : [item.branchId])),
        ),
        expectedWasmHash: expectedHashes[0] ?? null,
      };
    })
    .sort((left, right) => left.id.localeCompare(right.id));

  const codeGroups = new Map<string, TtlTarget[]>();
  for (const target of instanceTargets) {
    if (!target.expectedWasmHash) continue;
    const group = codeGroups.get(target.expectedWasmHash) ?? [];
    group.push(target);
    codeGroups.set(target.expectedWasmHash, group);
  }
  const expectedCodeTargets = [...codeGroups.entries()]
    .map(([hash, group]): TtlTarget => ({
      id: `code:${hash}`,
      kind: "contract_code",
      ledgerKeyXdr: codeLedgerKey(hash).toXDR("base64"),
      contractId: null,
      wasmHash: hash,
      roles: sortedUnique(group.flatMap((target) => target.roles)),
      branchIds: sortedUnique(group.flatMap((target) => target.branchIds)),
      expectedWasmHash: hash,
    }))
    .sort((left, right) => left.id.localeCompare(right.id));

  return {
    complete: blockers.length === 0,
    blockers: sortedUnique(blockers),
    instanceTargets,
    expectedCodeTargets,
  };
}

export function contractCodeLedgerKey(hash: string): xdr.LedgerKey {
  return codeLedgerKey(hash);
}
