import { resolve } from "node:path";

import {
  Address,
  Contract,
  Keypair,
  type xdr as XdrNamespace,
  nativeToScVal,
  type rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import type { RpcEndpoint } from "../src/shared/stellar/rpc-pool.js";
import { LUCENT_PERSISTENT_LAYOUT_PROVENANCE } from "../src/ttl/domain/persistent-target.js";
import { StellarPersistentInventoryReader } from "../src/ttl/stellar/persistent-inventory-reader.js";
import { lucentPersistentLedgerKey } from "../src/ttl/stellar/persistent-key-codec.js";

const deployment = loadDeploymentManifest(
  resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
  {
    environment: "testnet",
    rpcUrls: ["https://soroban-testnet.stellar.org"],
    submitRpcUrl: null,
    networkPassphrase: "Test SDF Network ; September 2015",
    horizonUrl: null,
  },
);

function branch() {
  const value = deployment.branches[0];
  if (!value) throw new Error("test deployment has no branch");
  return value;
}

function enumKey(name: string): XdrNamespace.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]);
}

function record(fields: Record<string, XdrNamespace.ScVal>): XdrNamespace.ScVal {
  return xdr.ScVal.scvMap(
    Object.entries(fields)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })),
  );
}

function ledgerEntry(
  key: XdrNamespace.LedgerKey,
  val: XdrNamespace.ScVal,
): rpc.Api.LedgerEntryResult {
  return {
    key,
    val: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: key.contractData().contract(),
        key: key.contractData().key(),
        durability: key.contractData().durability(),
        val,
      }),
    ),
    liveUntilLedgerSeq: 1_000,
  };
}

function fixture(
  includeNode: boolean,
  ownerBalance = 1,
  batchState?: { manager: string; members: number[] },
) {
  const selectedBranch = branch();
  const entries = new Map<string, rpc.Api.LedgerEntryResult>();
  const add = (entry: rpc.Api.LedgerEntryResult): void => {
    entries.set(entry.key.toXDR("base64"), entry);
  };
  const instances = {
    borrowerOperations: selectedBranch.contracts.borrowerOperations,
    collateralSurplusPool: selectedBranch.contracts.collateralSurplusPool,
    sortedTroves: selectedBranch.contracts.sortedTroves,
    stabilityPool: selectedBranch.contracts.stabilityPool,
    troveManager: selectedBranch.contracts.troveManager,
    troveNft: selectedBranch.contracts.troveNft,
  } as const;
  for (const [role, contractId] of Object.entries(instances) as Array<
    [keyof typeof instances, string]
  >) {
    const key = new Contract(contractId).getFootprint();
    const storage: XdrNamespace.ScMapEntry[] = [
      new xdr.ScMapEntry({
        key: enumKey("StorageVersion"),
        val: nativeToScVal(LUCENT_PERSISTENT_LAYOUT_PROVENANCE.storageVersions[role], {
          type: "u32",
        }),
      }),
    ];
    if (role === "troveManager") {
      storage.push(
        new xdr.ScMapEntry({
          key: enumKey("ActiveCount"),
          val: nativeToScVal(1n, { type: "u64" }),
        }),
        new xdr.ScMapEntry({ key: enumKey("LastZombieTrove"), val: xdr.ScVal.scvVoid() }),
      );
    }
    if (role === "sortedTroves") {
      storage.push(
        new xdr.ScMapEntry({ key: enumKey("Head"), val: nativeToScVal(1, { type: "u32" }) }),
        new xdr.ScMapEntry({ key: enumKey("Size"), val: nativeToScVal(1n, { type: "u64" }) }),
      );
    }
    if (role === "stabilityPool") {
      storage.push(
        new xdr.ScMapEntry({
          key: enumKey("CurrentScale"),
          val: nativeToScVal(0n, { type: "u64" }),
        }),
      );
    }
    add(
      ledgerEntry(
        key,
        xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1)),
            storage,
          }),
        ),
      ),
    );
  }

  const nodeKey = lucentPersistentLedgerKey(selectedBranch, { kind: "sorted_node", troveId: 1 });
  if (includeNode) {
    add(
      ledgerEntry(
        nodeKey,
        record({
          annual_rate: nativeToScVal(1n, { type: "i128" }),
          next: xdr.ScVal.scvVoid(),
          previous: xdr.ScVal.scvVoid(),
        }),
      ),
    );
  }
  const troveKey = lucentPersistentLedgerKey(selectedBranch, { kind: "trove", troveId: 1 });
  add(
    ledgerEntry(
      troveKey,
      record({
        batch_manager: batchState
          ? Address.fromString(batchState.manager).toScVal()
          : xdr.ScVal.scvVoid(),
        id: nativeToScVal(1, { type: "u32" }),
        status: enumKey("Active"),
      }),
    ),
  );
  const owner = Address.fromString("GA4RHHEWWFU2KMON4GRN4TQI5G26CSXQQT5WPVSIKUDBSW7X7MF5AIZT");
  add(
    ledgerEntry(
      lucentPersistentLedgerKey(selectedBranch, { kind: "nft_owner", troveId: 1 }),
      owner.toScVal(),
    ),
  );
  if (batchState) {
    for (const kind of ["trove_batch", "interest_batch_manager"] as const) {
      add(
        ledgerEntry(
          lucentPersistentLedgerKey(selectedBranch, {
            kind,
            manager: batchState.manager,
          }),
          record({ manager: Address.fromString(batchState.manager).toScVal() }),
        ),
      );
    }
    add(
      ledgerEntry(
        lucentPersistentLedgerKey(selectedBranch, {
          kind: "trove_batch_members",
          manager: batchState.manager,
        }),
        xdr.ScVal.scvVec(
          batchState.members.map((troveId) => nativeToScVal(troveId, { type: "u32" })),
        ),
      ),
    );
  }
  add(
    ledgerEntry(
      lucentPersistentLedgerKey(selectedBranch, { kind: "nft_balance", owner: owner.toString() }),
      nativeToScVal(ownerBalance, { type: "u32" }),
    ),
  );

  const server = {
    getLedgerEntries: async (
      ...keys: XdrNamespace.LedgerKey[]
    ): Promise<rpc.Api.GetLedgerEntriesResponse> => ({
      latestLedger: 100,
      entries: keys.flatMap((key) => {
        const entry = entries.get(key.toXDR("base64"));
        return entry ? [entry] : [];
      }),
    }),
  } as unknown as rpc.Server;
  return {
    selectedBranch,
    rpcPool: {
      withEndpoint: async <T>(
        _operation: string,
        callback: (endpoint: RpcEndpoint) => Promise<T>,
      ): Promise<T> => callback({ url: "https://rpc.example.test", server }),
    },
  };
}

describe("TTL persistent inventory reader", () => {
  it("walks only live sorted troves and derives their exact dependencies", async () => {
    const { selectedBranch, rpcPool } = fixture(true);
    const result = await new StellarPersistentInventoryReader(rpcPool, 50, 100).readBranch(
      selectedBranch,
      [],
    );

    expect(result).toMatchObject({
      proofLedger: 100n,
      troveReconciliationComplete: true,
      blockers: [],
    });
    expect(result.targets.map((target) => target.key.kind).sort()).toEqual([
      "nft_balance",
      "nft_owner",
      "sorted_node",
      "trove",
    ]);
  });

  it("fails closed when the sorted list points to a missing node", async () => {
    const { selectedBranch, rpcPool } = fixture(false);
    const result = await new StellarPersistentInventoryReader(rpcPool, 50, 100).readBranch(
      selectedBranch,
      [],
    );

    expect(result.troveReconciliationComplete).toBe(false);
    expect(result.blockers).toContain("xlm active trove 1 has no sorted node record");
  });

  it("fails closed when an NFT balance disagrees with reconciled live ownership", async () => {
    const { selectedBranch, rpcPool } = fixture(true, 2);
    const result = await new StellarPersistentInventoryReader(rpcPool, 50, 100).readBranch(
      selectedBranch,
      [],
    );

    expect(result.troveReconciliationComplete).toBe(false);
    expect(result.blockers).toContain(
      "xlm NFT balance does not match live ownership for GA4RHHEWWFU2KMON4GRN4TQI5G26CSXQQT5WPVSIKUDBSW7X7MF5AIZT",
    );
  });

  it("fails closed when stored batch membership disagrees with live troves", async () => {
    const manager = Keypair.random().publicKey();
    const { selectedBranch, rpcPool } = fixture(true, 1, { manager, members: [2] });
    const result = await new StellarPersistentInventoryReader(rpcPool, 50, 100).readBranch(
      selectedBranch,
      [],
    );

    expect(result.blockers).toContain(`xlm batch members do not match live troves for ${manager}`);
  });
});
