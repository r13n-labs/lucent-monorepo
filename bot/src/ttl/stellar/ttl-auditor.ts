import { type rpc, xdr } from "@stellar/stellar-sdk";

import type { NormalizedDeployment } from "../../shared/config/deployment-types.js";
import type { RpcEndpoint, RpcPool } from "../../shared/stellar/rpc-pool.js";
import { buildStaticTtlInventory, contractCodeLedgerKey } from "../domain/static-inventory.js";
import {
  type TtlAuditSnapshot,
  type TtlObservation,
  type TtlTarget,
  type TtlThresholds,
  classifyTtl,
} from "../domain/ttl-target.js";
import type { TtlPersistentInventoryProvider } from "../ports/persistent-inventory-provider.js";
import type { TtlAuditor } from "../ports/ttl-auditor.js";

export type TtlRpcClient = Pick<RpcPool, "withEndpoint">;

type RawObservation = TtlTarget & {
  liveUntilLedger: bigint | null;
  actualWasmHash: string | null;
  compatible: boolean;
};

function ledgerKey(target: TtlTarget): xdr.LedgerKey {
  return xdr.LedgerKey.fromXDR(target.ledgerKeyXdr, "base64");
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function instanceExecutable(entry: rpc.Api.LedgerEntryResult): {
  type: "wasm" | "stellar_asset";
  wasmHash: string | null;
} {
  if (entry.val.switch() !== xdr.LedgerEntryType.contractData()) {
    throw new Error("RPC returned a non-contract-data entry for a contract instance key");
  }
  const executable = entry.val.contractData().val().instance().executable();
  if (executable.switch() === xdr.ContractExecutableType.contractExecutableStellarAsset()) {
    return { type: "stellar_asset", wasmHash: null };
  }
  if (executable.switch() === xdr.ContractExecutableType.contractExecutableWasm()) {
    return { type: "wasm", wasmHash: Buffer.from(executable.wasmHash()).toString("hex") };
  }
  throw new Error(`unsupported contract executable type: ${executable.switch().name}`);
}

export class StellarTtlAuditor implements TtlAuditor {
  readonly #inventory;

  constructor(
    deployment: NormalizedDeployment,
    private readonly rpcPool: TtlRpcClient,
    private readonly thresholds: TtlThresholds,
    private readonly batchSize: number,
    private readonly clock: () => Date = () => new Date(),
    private readonly persistentInventory: TtlPersistentInventoryProvider | null = null,
  ) {
    this.#inventory = buildStaticTtlInventory(deployment);
  }

  async audit(): Promise<TtlAuditSnapshot> {
    const instanceRead = await this.#readTargets(this.#inventory.instanceTargets);
    const instanceRaw = this.#inventory.instanceTargets.map((target): RawObservation => {
      const entry = instanceRead.entries.get(target.ledgerKeyXdr);
      if (!entry) {
        return {
          ...target,
          liveUntilLedger: null,
          actualWasmHash: null,
          compatible: true,
        };
      }
      const executable = instanceExecutable(entry);
      const expectsAsset = target.kind === "asset_instance";
      const executableMatches = expectsAsset
        ? executable.type === "stellar_asset"
        : executable.type === "wasm";
      const hashMatches =
        !target.expectedWasmHash || executable.wasmHash === target.expectedWasmHash;
      return {
        ...target,
        liveUntilLedger:
          entry.liveUntilLedgerSeq === undefined ? null : BigInt(entry.liveUntilLedgerSeq),
        actualWasmHash: executable.wasmHash,
        compatible: executableMatches && hashMatches,
      };
    });

    const codeTargets = this.#codeTargets(instanceRaw);
    const codeRead = await this.#readTargets(codeTargets);
    const persistent = this.persistentInventory ? await this.persistentInventory.refresh() : null;
    const persistentTargets: TtlTarget[] = (persistent?.complete ? persistent.targets : []).map(
      (target) => ({
        id: `persistent:${target.id}`,
        kind: "persistent_contract_data",
        ledgerKeyXdr: target.ledgerKeyXdr,
        contractId: target.contractId,
        wasmHash: null,
        roles: [`persistent:${target.key.kind}`],
        branchIds: [target.branchId],
        expectedWasmHash: null,
      }),
    );
    const persistentRead = await this.#readTargets(persistentTargets);
    const latestLedger = [
      BigInt(instanceRead.latestLedger),
      BigInt(codeRead.latestLedger),
      BigInt(persistentRead.latestLedger),
      persistent?.proofLedger ?? 0n,
    ].reduce((highest, value) => (value > highest ? value : highest));
    const codeRaw = codeTargets.map((target): RawObservation => {
      const entry = codeRead.entries.get(target.ledgerKeyXdr);
      return {
        ...target,
        liveUntilLedger:
          entry?.liveUntilLedgerSeq === undefined ? null : BigInt(entry.liveUntilLedgerSeq),
        actualWasmHash: target.wasmHash,
        compatible: entry ? entry.val.switch() === xdr.LedgerEntryType.contractCode() : true,
      };
    });
    const persistentRaw = persistentTargets.map((target): RawObservation => {
      const entry = persistentRead.entries.get(target.ledgerKeyXdr);
      return {
        ...target,
        liveUntilLedger:
          entry?.liveUntilLedgerSeq === undefined ? null : BigInt(entry.liveUntilLedgerSeq),
        actualWasmHash: null,
        compatible: entry ? entry.val.switch() === xdr.LedgerEntryType.contractData() : true,
      };
    });
    const targets = [...instanceRaw, ...codeRaw, ...persistentRaw]
      .map((raw): TtlObservation => {
        const remainingLedgers =
          raw.liveUntilLedger === null
            ? null
            : raw.liveUntilLedger > latestLedger
              ? raw.liveUntilLedger - latestLedger
              : 0n;
        return {
          id: raw.id,
          kind: raw.kind,
          ledgerKeyXdr: raw.ledgerKeyXdr,
          contractId: raw.contractId,
          wasmHash: raw.wasmHash,
          roles: raw.roles,
          branchIds: raw.branchIds,
          expectedWasmHash: raw.expectedWasmHash,
          latestLedger,
          liveUntilLedger: raw.liveUntilLedger,
          remainingLedgers,
          state: classifyTtl(remainingLedgers, raw.compatible, this.thresholds),
          actualWasmHash: raw.actualWasmHash,
        };
      })
      .sort((left, right) => left.id.localeCompare(right.id));
    const unhealthy = targets.filter(
      (target) => target.state === "missing" || target.state === "incompatible",
    );
    const blockers = [
      ...this.#inventory.blockers,
      ...(persistent?.blockers ?? []),
      ...unhealthy.map((target) => `${target.id} is ${target.state}`),
    ];
    const persistentCoverage = persistent
      ? persistent.complete
        ? "complete"
        : "incomplete"
      : "not-implemented";

    return {
      observedAt: this.clock().toISOString(),
      latestLedger,
      staticInventoryComplete: this.#inventory.complete,
      persistentCoverage,
      productionReady:
        this.#inventory.complete && persistent?.complete === true && unhealthy.length === 0,
      blockers: sortedUnique(blockers),
      targets,
    };
  }

  #codeTargets(instances: RawObservation[]): TtlTarget[] {
    const groups = new Map<string, TtlTarget[]>();
    for (const target of this.#inventory.expectedCodeTargets) {
      groups.set(target.wasmHash ?? "", [target]);
    }
    for (const instance of instances) {
      if (!instance.actualWasmHash) continue;
      const group = groups.get(instance.actualWasmHash) ?? [];
      group.push(instance);
      groups.set(instance.actualWasmHash, group);
    }
    return [...groups.entries()]
      .filter(([hash]) => hash !== "")
      .map(([hash, group]): TtlTarget => ({
        id: `code:${hash}`,
        kind: "contract_code",
        ledgerKeyXdr: contractCodeLedgerKey(hash).toXDR("base64"),
        contractId: null,
        wasmHash: hash,
        roles: sortedUnique(group.flatMap((target) => target.roles)),
        branchIds: sortedUnique(group.flatMap((target) => target.branchIds)),
        expectedWasmHash: group.some((target) => target.expectedWasmHash === hash) ? hash : null,
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  async #readTargets(targets: TtlTarget[]): Promise<{
    entries: Map<string, rpc.Api.LedgerEntryResult>;
    latestLedger: number;
  }> {
    const entries = new Map<string, rpc.Api.LedgerEntryResult>();
    let latestLedger = 0;
    for (let offset = 0; offset < targets.length; offset += this.batchSize) {
      const batch = targets.slice(offset, offset + this.batchSize);
      if (batch.length === 0) continue;
      const response = await this.rpcPool.withEndpoint(
        "TTL ledger entry audit",
        async (endpoint: RpcEndpoint) => endpoint.server.getLedgerEntries(...batch.map(ledgerKey)),
      );
      latestLedger = Math.max(latestLedger, response.latestLedger);
      for (const entry of response.entries) {
        entries.set(entry.key.toXDR("base64"), entry);
      }
    }
    return { entries, latestLedger };
  }
}
