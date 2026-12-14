import { Address, Contract, type rpc, scValToNative, type xdr } from "@stellar/stellar-sdk";

import type { NormalizedBranch } from "../../shared/config/deployment-types.js";
import type { RpcEndpoint, RpcPool } from "../../shared/stellar/rpc-pool.js";
import type {
  TtlActorLifecycle,
  TtlDynamicActor,
  TtlDynamicActorKind,
} from "../domain/inventory-state.js";
import type { PersistentStorageVersions } from "../domain/persistent-inventory.js";
import type {
  LucentPersistentKeySpec,
  LucentPersistentTarget,
  LucentPersistentTargetLifecycle,
  LucentPersistentTargetSource,
} from "../domain/persistent-target.js";
import { createLucentPersistentTarget, lucentPersistentLedgerKey } from "./persistent-key-codec.js";

const MAX_STABILITY_SCALE_SPAN = 8n;

type TargetDescriptor = {
  key: LucentPersistentKeySpec;
  source: LucentPersistentTargetSource;
  lifecycle: LucentPersistentTargetLifecycle;
};

export type TtlActorReconciliation = {
  kind: TtlDynamicActorKind;
  actorId: string;
  lifecycle: TtlActorLifecycle;
};

export type BranchPersistentInventoryRead = {
  branchId: string;
  proofLedger: bigint;
  storageVersions: Partial<PersistentStorageVersions>;
  troveReconciliationComplete: boolean;
  blockers: string[];
  targets: LucentPersistentTarget[];
  actorUpdates: TtlActorReconciliation[];
};

type LedgerRead = {
  latestLedger: bigint;
  entries: Map<string, rpc.Api.LedgerEntryResult>;
};

function keyXdr(key: xdr.LedgerKey): string {
  return key.toXDR("base64");
}

function nativeRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${field} has an unexpected ledger encoding`);
  }
  return value as Record<string, unknown>;
}

function nativeNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${field} is not a non-negative integer`);
  }
  return value;
}

function nativeBigInt(value: unknown, field: string): bigint {
  if (typeof value !== "bigint") throw new Error(`${field} is not an integer`);
  return value;
}

function nativeAddress(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field} is not an address`);
  try {
    Address.fromString(value);
  } catch {
    throw new Error(`${field} is not a valid Soroban address`);
  }
  return value;
}

function enumTag(value: unknown, field: string): string {
  if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== "string") {
    throw new Error(`${field} has an unexpected enum encoding`);
  }
  return value[0];
}

function contractDataValue(entry: rpc.Api.LedgerEntryResult, field: string): unknown {
  if (entry.val.switch().name !== "contractData") {
    throw new Error(`${field} is not contract data`);
  }
  return scValToNative(entry.val.contractData().val()) as unknown;
}

function instanceStorage(entry: rpc.Api.LedgerEntryResult, field: string): Map<string, unknown> {
  if (entry.val.switch().name !== "contractData") throw new Error(`${field} is not contract data`);
  const value = entry.val.contractData().val();
  if (value.switch().name !== "scvContractInstance") {
    throw new Error(`${field} is not a contract instance`);
  }
  const storage = new Map<string, unknown>();
  for (const item of value.instance().storage() ?? []) {
    const key = scValToNative(item.key()) as unknown;
    if (!Array.isArray(key) || key.length !== 1 || typeof key[0] !== "string") {
      throw new Error(`${field} contains an unsupported instance key`);
    }
    storage.set(key[0], scValToNative(item.val()) as unknown);
  }
  return storage;
}

function requiredStorage(storage: Map<string, unknown>, key: string, field: string): unknown {
  if (!storage.has(key)) throw new Error(`${field} instance storage omits ${key}`);
  return storage.get(key);
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function targetSourceForActor(actor: TtlDynamicActor): LucentPersistentTargetSource {
  switch (actor.discoverySource) {
    case "reviewed-seed":
      return "reviewed-seed";
    case "event":
      return "durable-event";
    case "reconciliation":
      return "trove-reconciliation";
  }
}

export class StellarPersistentInventoryReader {
  constructor(
    private readonly rpcPool: Pick<RpcPool, "withEndpoint">,
    private readonly batchSize: number,
    private readonly maxTroveIds: number,
  ) {
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 200) {
      throw new Error("persistent inventory RPC batch size must be between 1 and 200");
    }
    if (!Number.isInteger(maxTroveIds) || maxTroveIds < 1 || maxTroveIds > 1_000_000) {
      throw new Error("persistent inventory trove limit must be between 1 and 1000000");
    }
  }

  async readBranch(
    branch: NormalizedBranch,
    knownActors: readonly TtlDynamicActor[],
  ): Promise<BranchPersistentInventoryRead> {
    let proofLedger = 0n;
    const read = async (keys: readonly xdr.LedgerKey[]): Promise<LedgerRead> => {
      const entries = new Map<string, rpc.Api.LedgerEntryResult>();
      let latestLedger = 0n;
      for (let offset = 0; offset < keys.length; offset += this.batchSize) {
        const batch = keys.slice(offset, offset + this.batchSize);
        if (batch.length === 0) continue;
        const response = await this.rpcPool.withEndpoint(
          "read Lucent persistent inventory",
          async (endpoint: RpcEndpoint) => endpoint.server.getLedgerEntries(...batch),
        );
        latestLedger =
          latestLedger > BigInt(response.latestLedger)
            ? latestLedger
            : BigInt(response.latestLedger);
        for (const entry of response.entries) entries.set(keyXdr(entry.key), entry);
      }
      proofLedger = proofLedger > latestLedger ? proofLedger : latestLedger;
      return { latestLedger, entries };
    };

    const instanceContracts = {
      borrowerOperations: branch.contracts.borrowerOperations,
      collateralSurplusPool: branch.contracts.collateralSurplusPool,
      sortedTroves: branch.contracts.sortedTroves,
      stabilityPool: branch.contracts.stabilityPool,
      troveManager: branch.contracts.troveManager,
      troveNft: branch.contracts.troveNft,
    } as const;
    const instanceKeys = Object.values(instanceContracts).map((contractId) =>
      new Contract(contractId).getFootprint(),
    );
    const instanceRead = await read(instanceKeys);
    const instanceState = new Map<keyof typeof instanceContracts, Map<string, unknown>>();
    const storageVersions: Partial<PersistentStorageVersions> = {};
    for (const [role, contractId] of Object.entries(instanceContracts) as Array<
      [keyof typeof instanceContracts, string]
    >) {
      const key = new Contract(contractId).getFootprint();
      const entry = instanceRead.entries.get(keyXdr(key));
      if (!entry) throw new Error(`${branch.id} ${role} contract instance is missing`);
      const storage = instanceStorage(entry, `${branch.id} ${role}`);
      instanceState.set(role, storage);
      storageVersions[role] = nativeNumber(
        requiredStorage(storage, "StorageVersion", `${branch.id} ${role}`),
        `${branch.id} ${role} StorageVersion`,
      );
    }

    const troveManager = instanceState.get("troveManager");
    const stabilityPool = instanceState.get("stabilityPool");
    const sortedTroves = instanceState.get("sortedTroves");
    if (!troveManager || !stabilityPool || !sortedTroves) {
      throw new Error("persistent instance state is incomplete");
    }
    const activeCount = nativeBigInt(
      requiredStorage(troveManager, "ActiveCount", `${branch.id} troveManager`),
      `${branch.id} ActiveCount`,
    );
    const lastZombieValue = requiredStorage(
      troveManager,
      "LastZombieTrove",
      `${branch.id} troveManager`,
    );
    const lastZombieTrove =
      lastZombieValue === null
        ? null
        : nativeNumber(lastZombieValue, `${branch.id} LastZombieTrove`);
    const currentScale = nativeBigInt(
      requiredStorage(stabilityPool, "CurrentScale", `${branch.id} stabilityPool`),
      `${branch.id} CurrentScale`,
    );
    const sortedSize = nativeBigInt(
      requiredStorage(sortedTroves, "Size", `${branch.id} sortedTroves`),
      `${branch.id} SortedTroves Size`,
    );
    const headValue = requiredStorage(sortedTroves, "Head", `${branch.id} sortedTroves`);
    const sortedHead =
      headValue === null ? null : nativeNumber(headValue, `${branch.id} SortedTroves Head`);
    if (sortedSize > BigInt(this.maxTroveIds)) {
      return {
        branchId: branch.id,
        proofLedger,
        storageVersions,
        troveReconciliationComplete: false,
        blockers: [
          `${branch.id} live sorted-trove count ${sortedSize} exceeds configured limit ${this.maxTroveIds}`,
        ],
        targets: [],
        actorUpdates: [],
      };
    }

    const descriptors = new Map<string, TargetDescriptor>();
    const addTarget = (descriptor: TargetDescriptor): void => {
      const key = keyXdr(lucentPersistentLedgerKey(branch, descriptor.key));
      descriptors.set(key, descriptor);
    };
    const blockers: string[] = [];
    const troveBlockers: string[] = [];
    const activeIds: number[] = [];
    const visited = new Set<number>();
    const traversedNodes = new Map<string, rpc.Api.LedgerEntryResult>();
    let current = sortedHead;
    while (current !== null) {
      if (current < 1 || current > 0xffff_ffff) {
        troveBlockers.push(`${branch.id} sorted list contains invalid trove ID ${current}`);
        break;
      }
      if (visited.has(current)) {
        troveBlockers.push(`${branch.id} sorted list contains a cycle at trove ${current}`);
        break;
      }
      if (activeIds.length >= this.maxTroveIds) {
        troveBlockers.push(`${branch.id} sorted traversal exceeded ${this.maxTroveIds} nodes`);
        break;
      }
      visited.add(current);
      activeIds.push(current);
      const node = { kind: "sorted_node" as const, troveId: current };
      addTarget({ key: node, source: "trove-reconciliation", lifecycle: "required" });
      const nodeKey = lucentPersistentLedgerKey(branch, node);
      const nodeRead = await read([nodeKey]);
      const entry = nodeRead.entries.get(keyXdr(nodeKey));
      if (!entry) {
        troveBlockers.push(`${branch.id} active trove ${current} has no sorted node record`);
        break;
      }
      traversedNodes.set(keyXdr(nodeKey), entry);
      const value = nativeRecord(
        contractDataValue(entry, `${branch.id} sorted node ${current}`),
        "sorted node",
      );
      current =
        value.next === null ? null : nativeNumber(value.next, `${branch.id} node ${current} next`);
    }
    if (BigInt(activeIds.length) !== sortedSize) {
      troveBlockers.push(
        `${branch.id} walked ${activeIds.length} sorted nodes but contract reports ${sortedSize}`,
      );
    }
    if (lastZombieTrove !== null && (lastZombieTrove < 1 || lastZombieTrove > 0xffff_ffff)) {
      troveBlockers.push(`${branch.id} LastZombieTrove is not a positive u32`);
    }
    if (lastZombieTrove !== null && visited.has(lastZombieTrove)) {
      troveBlockers.push(`${branch.id} LastZombieTrove is also present in the active sorted list`);
    }
    const validZombieTrove =
      lastZombieTrove !== null &&
      lastZombieTrove >= 1 &&
      lastZombieTrove <= 0xffff_ffff &&
      !visited.has(lastZombieTrove)
        ? lastZombieTrove
        : null;
    const expectedTroveIds = [
      ...activeIds,
      ...(validZombieTrove === null ? [] : [validZombieTrove]),
    ];
    if (BigInt(expectedTroveIds.length) !== activeCount) {
      troveBlockers.push(
        `${branch.id} enumerated live trove count ${expectedTroveIds.length} does not match ActiveCount ${activeCount}`,
      );
    }
    const troveSpecs: LucentPersistentKeySpec[] = expectedTroveIds.map((troveId) => ({
      kind: "trove",
      troveId,
    }));
    const troveRead = await read(troveSpecs.map((spec) => lucentPersistentLedgerKey(branch, spec)));
    const liveTroves: Array<{ id: number; status: "Active" | "Zombie"; manager: string | null }> =
      [];
    for (const spec of troveSpecs) {
      if (spec.kind !== "trove") continue;
      addTarget({ key: spec, source: "trove-reconciliation", lifecycle: "required" });
      const entry = troveRead.entries.get(keyXdr(lucentPersistentLedgerKey(branch, spec)));
      if (!entry) {
        troveBlockers.push(`${branch.id} live trove ${spec.troveId} has no trove record`);
        continue;
      }
      const value = nativeRecord(
        contractDataValue(entry, `${branch.id} trove ${spec.troveId}`),
        "trove",
      );
      const storedId = nativeNumber(value.id, `${branch.id} trove ${spec.troveId} id`);
      if (storedId !== spec.troveId) throw new Error(`${branch.id} trove key/value ID mismatch`);
      const status = enumTag(value.status, `${branch.id} trove ${spec.troveId} status`);
      const expectedStatus = visited.has(spec.troveId) ? "Active" : "Zombie";
      if (status !== expectedStatus) {
        troveBlockers.push(
          `${branch.id} trove ${spec.troveId} is ${status}, expected ${expectedStatus}`,
        );
        continue;
      }
      const manager =
        value.batch_manager === null
          ? null
          : nativeAddress(value.batch_manager, `${branch.id} trove ${spec.troveId} batch manager`);
      liveTroves.push({ id: spec.troveId, status, manager });
    }

    const managers = new Set(
      knownActors
        .filter((actor) => actor.kind === "registered_batch_manager")
        .map((actor) => actor.actorId),
    );
    const managerSources = new Map<string, LucentPersistentTargetSource>();
    for (const actor of knownActors) {
      if (actor.kind === "registered_batch_manager") {
        managerSources.set(actor.actorId, targetSourceForActor(actor));
      }
    }
    for (const trove of liveTroves) {
      if (trove.manager) {
        managers.add(trove.manager);
        managerSources.set(trove.manager, "trove-reconciliation");
      }
    }
    const dependencySpecs: LucentPersistentKeySpec[] = [];
    for (const trove of liveTroves) {
      dependencySpecs.push(
        { kind: "nft_owner", troveId: trove.id },
        { kind: "interest_delegate", troveId: trove.id },
      );
    }
    for (const manager of managers) {
      dependencySpecs.push(
        { kind: "trove_batch", manager },
        { kind: "trove_batch_members", manager },
        { kind: "interest_batch_manager", manager },
      );
    }
    const actorCandidates = knownActors.filter(
      (actor) => actor.kind !== "registered_batch_manager" && actor.lifecycle !== "retired",
    );
    for (const actor of actorCandidates) {
      dependencySpecs.push(
        actor.kind === "stability_depositor"
          ? { kind: "stability_deposit", depositor: actor.actorId }
          : { kind: "collateral_surplus_claim", account: actor.actorId },
      );
    }
    const dependencyRead = await read(
      dependencySpecs.map((spec) => lucentPersistentLedgerKey(branch, spec)),
    );
    const entryFor = (spec: LucentPersistentKeySpec): rpc.Api.LedgerEntryResult | undefined =>
      dependencyRead.entries.get(keyXdr(lucentPersistentLedgerKey(branch, spec))) ??
      traversedNodes.get(keyXdr(lucentPersistentLedgerKey(branch, spec)));
    const owners = new Map<string, number>();
    for (const trove of liveTroves) {
      const ownerKey = { kind: "nft_owner" as const, troveId: trove.id };
      const ownerEntry = entryFor(ownerKey);
      addTarget({ key: ownerKey, source: "trove-reconciliation", lifecycle: "required" });
      if (!ownerEntry) {
        troveBlockers.push(`${branch.id} live trove ${trove.id} has no NFT owner record`);
      } else {
        const owner = nativeAddress(
          contractDataValue(ownerEntry, `${branch.id} NFT owner ${trove.id}`),
          `${branch.id} NFT owner ${trove.id}`,
        );
        owners.set(owner, (owners.get(owner) ?? 0) + 1);
      }
      const delegateKey = { kind: "interest_delegate" as const, troveId: trove.id };
      if (entryFor(delegateKey)) {
        addTarget({
          key: delegateKey,
          source: "trove-reconciliation",
          lifecycle: "optional-if-present",
        });
      }
      if (trove.status === "Active") {
        const nodeKey = { kind: "sorted_node" as const, troveId: trove.id };
        addTarget({ key: nodeKey, source: "trove-reconciliation", lifecycle: "required" });
        if (!entryFor(nodeKey)) {
          troveBlockers.push(`${branch.id} active trove ${trove.id} has no sorted node record`);
        }
      }
    }

    const actorUpdates: TtlActorReconciliation[] = [];
    for (const manager of uniqueSorted(managers)) {
      const batch = { kind: "trove_batch" as const, manager };
      const members = { kind: "trove_batch_members" as const, manager };
      const config = { kind: "interest_batch_manager" as const, manager };
      const source = managerSources.get(manager) ?? "trove-reconciliation";
      addTarget({ key: batch, source, lifecycle: "required" });
      addTarget({ key: config, source, lifecycle: "required" });
      const batchEntry = entryFor(batch);
      const configEntry = entryFor(config);
      if (!batchEntry || !configEntry) {
        blockers.push(`${branch.id} registered batch manager ${manager} has incomplete state`);
      }
      for (const [entry, field] of [
        [batchEntry, "TroveManager batch"],
        [configEntry, "BorrowerOperations batch manager"],
      ] as const) {
        if (!entry) continue;
        const value = nativeRecord(
          contractDataValue(entry, `${branch.id} ${field} ${manager}`),
          field,
        );
        if (nativeAddress(value.manager, `${branch.id} ${field} manager`) !== manager) {
          blockers.push(`${branch.id} ${field} key/value manager mismatch for ${manager}`);
        }
      }
      const expectedMembers = liveTroves
        .filter((trove) => trove.manager === manager)
        .map((trove) => trove.id)
        .sort((left, right) => left - right);
      const membersEntry = entryFor(members);
      if (membersEntry) {
        addTarget({
          key: members,
          source,
          lifecycle: expectedMembers.length > 0 ? "required" : "optional-if-present",
        });
        const nativeMembers = contractDataValue(
          membersEntry,
          `${branch.id} batch members ${manager}`,
        );
        if (!Array.isArray(nativeMembers)) {
          throw new Error(
            `${branch.id} batch members ${manager} has an unexpected ledger encoding`,
          );
        }
        const actualMembers = nativeMembers
          .map((value) => nativeNumber(value, `${branch.id} batch member`))
          .sort((left, right) => left - right);
        if (
          actualMembers.length !== expectedMembers.length ||
          actualMembers.some((value, index) => value !== expectedMembers[index])
        ) {
          blockers.push(`${branch.id} batch members do not match live troves for ${manager}`);
        }
      } else if (expectedMembers.length > 0) {
        addTarget({ key: members, source, lifecycle: "required" });
        blockers.push(`${branch.id} active batch manager ${manager} has no member list`);
      }
      actorUpdates.push({
        kind: "registered_batch_manager",
        actorId: manager,
        lifecycle: "active",
      });
    }

    const sumSpecs = new Map<string, LucentPersistentKeySpec>();
    const requiredSumKeys = new Set<string>();
    for (const actor of actorCandidates) {
      if (actor.kind === "stability_depositor") {
        const deposit = { kind: "stability_deposit" as const, depositor: actor.actorId };
        const entry = entryFor(deposit);
        let lifecycle: TtlActorLifecycle = "retired";
        if (entry) {
          const value = nativeRecord(
            contractDataValue(entry, `${branch.id} deposit ${actor.actorId}`),
            "deposit",
          );
          const initialDeposit = nativeBigInt(value.initial_deposit, "deposit initial_deposit");
          const stashedCollateral = nativeBigInt(
            value.stashed_collateral,
            "deposit stashed_collateral",
          );
          if (initialDeposit < 0n || stashedCollateral < 0n) {
            blockers.push(`${branch.id} depositor ${actor.actorId} has negative persistent state`);
          } else if (initialDeposit > 0n || stashedCollateral > 0n) {
            lifecycle = "active";
            addTarget({ key: deposit, source: targetSourceForActor(actor), lifecycle: "required" });
            if (initialDeposit > 0n) {
              const product = nativeBigInt(value.product, "deposit product");
              const snapshotCollateralSum = nativeBigInt(
                value.collateral_sum,
                "deposit collateral_sum",
              );
              const snapshotYieldSum = nativeBigInt(value.yield_sum, "deposit yield_sum");
              if (product <= 0n || snapshotCollateralSum < 0n || snapshotYieldSum < 0n) {
                blockers.push(`${branch.id} depositor ${actor.actorId} has invalid snapshot state`);
              }
              const snapshotScale = nativeBigInt(value.scale, "deposit scale");
              if (snapshotScale > currentScale) {
                blockers.push(`${branch.id} depositor ${actor.actorId} has a future scale`);
              } else {
                const end =
                  snapshotScale + MAX_STABILITY_SCALE_SPAN < currentScale
                    ? snapshotScale + MAX_STABILITY_SCALE_SPAN
                    : currentScale;
                for (let scale = snapshotScale; scale <= end; scale += 1n) {
                  for (const key of [
                    { kind: "stability_collateral_sum" as const, scale },
                    { kind: "stability_yield_sum" as const, scale },
                  ]) {
                    const ledgerKey = keyXdr(lucentPersistentLedgerKey(branch, key));
                    sumSpecs.set(ledgerKey, key);
                    if (
                      scale === snapshotScale &&
                      ((key.kind === "stability_collateral_sum" && snapshotCollateralSum !== 0n) ||
                        (key.kind === "stability_yield_sum" && snapshotYieldSum !== 0n))
                    ) {
                      requiredSumKeys.add(ledgerKey);
                    }
                  }
                }
              }
            }
          }
        }
        actorUpdates.push({ kind: actor.kind, actorId: actor.actorId, lifecycle });
      } else {
        const claim = { kind: "collateral_surplus_claim" as const, account: actor.actorId };
        const entry = entryFor(claim);
        let lifecycle: TtlActorLifecycle = "retired";
        if (entry) {
          const amount = nativeBigInt(
            contractDataValue(entry, `${branch.id} claim ${actor.actorId}`),
            "claimable amount",
          );
          if (amount < 0n)
            blockers.push(`${branch.id} claimant ${actor.actorId} has negative surplus`);
          if (amount > 0n) {
            lifecycle = "active";
            addTarget({ key: claim, source: targetSourceForActor(actor), lifecycle: "required" });
          }
        }
        actorUpdates.push({ kind: actor.kind, actorId: actor.actorId, lifecycle });
      }
    }

    const finalSpecs: LucentPersistentKeySpec[] = [
      ...[...owners.keys()].map((owner) => ({ kind: "nft_balance" as const, owner })),
      ...sumSpecs.values(),
    ];
    const finalRead = await read(finalSpecs.map((spec) => lucentPersistentLedgerKey(branch, spec)));
    for (const [owner, expectedBalance] of owners) {
      const balance = { kind: "nft_balance" as const, owner };
      addTarget({ key: balance, source: "trove-reconciliation", lifecycle: "required" });
      const balanceEntry = finalRead.entries.get(
        keyXdr(lucentPersistentLedgerKey(branch, balance)),
      );
      if (!balanceEntry) {
        troveBlockers.push(`${branch.id} NFT owner ${owner} has no balance record`);
      } else if (
        nativeNumber(
          contractDataValue(balanceEntry, `${branch.id} NFT balance ${owner}`),
          `${branch.id} NFT balance ${owner}`,
        ) !== expectedBalance
      ) {
        troveBlockers.push(`${branch.id} NFT balance does not match live ownership for ${owner}`);
      }
    }
    for (const [xdrKey, spec] of sumSpecs) {
      if (finalRead.entries.has(xdrKey)) {
        addTarget({
          key: spec,
          source: "derived-reward-scale",
          lifecycle: requiredSumKeys.has(xdrKey) ? "required" : "optional-if-present",
        });
      } else if (requiredSumKeys.has(xdrKey)) {
        addTarget({ key: spec, source: "derived-reward-scale", lifecycle: "required" });
        blockers.push(`${branch.id} depositor snapshot references a missing reward sum`);
      }
    }

    blockers.push(...troveBlockers);
    const targets = [...descriptors.values()]
      .map((descriptor) => createLucentPersistentTarget({ branch, ...descriptor, proofLedger }))
      .sort((left, right) => left.id.localeCompare(right.id));
    return {
      branchId: branch.id,
      proofLedger,
      storageVersions,
      troveReconciliationComplete: troveBlockers.length === 0,
      blockers: uniqueSorted(blockers),
      targets,
      actorUpdates,
    };
  }
}
