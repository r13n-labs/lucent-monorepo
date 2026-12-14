import { resolve } from "node:path";

import { type rpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import type { RpcEndpoint } from "../src/shared/stellar/rpc-pool.js";
import { buildStaticTtlInventory } from "../src/ttl/domain/static-inventory.js";
import type { TtlTarget } from "../src/ttl/domain/ttl-target.js";
import { createLucentPersistentTarget } from "../src/ttl/stellar/persistent-key-codec.js";
import { StellarTtlAuditor, type TtlRpcClient } from "../src/ttl/stellar/ttl-auditor.js";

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

function deploymentBranch() {
  const branch = deployment.branches[0];
  if (!branch) throw new Error("test deployment has no branch");
  return branch;
}

class FakeTtlRpcClient implements TtlRpcClient {
  calls = 0;
  readonly #instances = new Map(
    buildStaticTtlInventory(deployment).instanceTargets.map((target) => [
      target.ledgerKeyXdr,
      target,
    ]),
  );

  constructor(private readonly mismatchRole: string | null = null) {}

  async withEndpoint<T>(
    _operation: string,
    callback: (endpoint: RpcEndpoint) => Promise<T>,
  ): Promise<T> {
    this.calls += 1;
    const server = {
      getLedgerEntries: async (
        ...keys: xdr.LedgerKey[]
      ): Promise<rpc.Api.GetLedgerEntriesResponse> => ({
        latestLedger: 100,
        entries: keys.map((key) => this.#entry(key)),
      }),
    } as unknown as rpc.Server;
    return callback({ url: "https://rpc.example.test", server });
  }

  #entry(key: xdr.LedgerKey): rpc.Api.LedgerEntryResult {
    if (key.switch() === xdr.LedgerEntryType.contractCode()) {
      const hash = key.contractCode().hash();
      return {
        key,
        val: xdr.LedgerEntryData.contractCode(
          new xdr.ContractCodeEntry({
            ext: new xdr.ContractCodeEntryExt(0),
            hash,
            code: Buffer.from([0]),
          }),
        ),
        liveUntilLedgerSeq: 1_000,
      };
    }
    const target = this.#instances.get(key.toXDR("base64"));
    if (!target) {
      return {
        key,
        val: xdr.LedgerEntryData.contractData(
          new xdr.ContractDataEntry({
            ext: new xdr.ExtensionPoint(0),
            contract: key.contractData().contract(),
            key: key.contractData().key(),
            durability: key.contractData().durability(),
            val: xdr.ScVal.scvI128(
              new xdr.Int128Parts({
                hi: xdr.Int64.fromString("0"),
                lo: xdr.Uint64.fromString("1"),
              }),
            ),
          }),
        ),
        liveUntilLedgerSeq: 1_000,
      };
    }
    return {
      key,
      val: xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: new xdr.ExtensionPoint(0),
          contract: key.contractData().contract(),
          key: key.contractData().key(),
          durability: key.contractData().durability(),
          val: xdr.ScVal.scvContractInstance(
            new xdr.ScContractInstance({
              executable: this.#executable(target),
              storage: null,
            }),
          ),
        }),
      ),
      liveUntilLedgerSeq: 1_000,
    };
  }

  #executable(target: TtlTarget): xdr.ContractExecutable {
    if (target.kind === "asset_instance") {
      return xdr.ContractExecutable.contractExecutableStellarAsset();
    }
    const hash = target.roles.includes(this.mismatchRole ?? "")
      ? "07".repeat(32)
      : target.expectedWasmHash;
    if (!hash) throw new Error("fake Wasm instance requires an expected hash");
    return xdr.ContractExecutable.contractExecutableWasm(Buffer.from(hash, "hex"));
  }
}

const thresholds = {
  warningLedgers: 300n,
  renewalLedgers: 200n,
  criticalLedgers: 100n,
};

describe("Stellar TTL auditor", () => {
  it("reads bounded batches and validates all instance and code targets", async () => {
    const rpcClient = new FakeTtlRpcClient();
    const auditor = new StellarTtlAuditor(
      deployment,
      rpcClient,
      thresholds,
      5,
      () => new Date("2026-09-09T00:00:00.000Z"),
    );
    const snapshot = await auditor.audit();

    expect(rpcClient.calls).toBe(6);
    expect(snapshot.targets).toHaveLength(28);
    expect(snapshot.targets.every((target) => target.state === "healthy")).toBe(true);
    expect(snapshot.latestLedger).toBe(100n);
    expect(snapshot.blockers).toEqual([]);
  });

  it("fails compatibility when the live Wasm hash differs from the manifest", async () => {
    const auditor = new StellarTtlAuditor(
      deployment,
      new FakeTtlRpcClient("branchManager"),
      thresholds,
      50,
    );
    const snapshot = await auditor.audit();
    const branchManager = snapshot.targets.find(
      (target) => target.kind === "contract_instance" && target.roles.includes("branchManager"),
    );

    expect(branchManager?.state).toBe("incompatible");
    expect(snapshot.blockers).toContain(`${branchManager?.id} is incompatible`);
    expect(snapshot.targets).toHaveLength(29);
  });

  it("adds proven persistent keys and opens the production-readiness gate", async () => {
    const target = createLucentPersistentTarget({
      branch: deploymentBranch(),
      key: { kind: "trove", troveId: 1 },
      source: "trove-reconciliation",
      lifecycle: "required",
      proofLedger: 100n,
    });
    const auditor = new StellarTtlAuditor(
      deployment,
      new FakeTtlRpcClient(),
      thresholds,
      50,
      () => new Date("2026-09-09T00:00:00.000Z"),
      {
        refresh: async () => ({
          complete: true,
          fingerprint: "ab".repeat(32),
          proofLedger: 100n,
          blockers: [],
          targets: [target],
        }),
      },
    );

    const snapshot = await auditor.audit();

    expect(snapshot.persistentCoverage).toBe("complete");
    expect(snapshot.productionReady).toBe(true);
    expect(snapshot.targets).toContainEqual(
      expect.objectContaining({
        id: `persistent:${target.id}`,
        kind: "persistent_contract_data",
        state: "healthy",
      }),
    );
  });
});
