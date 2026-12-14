import { resolve } from "node:path";

import {
  Account,
  Address,
  Contract,
  Keypair,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  type rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import { lucentPersistentLedgerKey } from "../src/ttl/stellar/persistent-key-codec.js";
import type { TtlUserRenewalRpc } from "../src/ttl/stellar/user-renewal-builder.js";
import {
  StellarTtlUserRenewalBuilder,
  assertTtlUserRenewalTransactionScope,
  resolveTtlUserRenewalCall,
} from "../src/ttl/stellar/user-renewal-builder.js";

const deployment = loadDeploymentManifest(
  resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
  {
    environment: "testnet",
    rpcUrls: ["https://rpc.example.test"],
    submitRpcUrl: null,
    networkPassphrase: "Test SDF Network ; September 2015",
    horizonUrl: null,
  },
);
const branch = deployment.branches[0];
if (!branch) throw new Error("test deployment has no branch");

function ledgerEntry(
  key: xdr.LedgerKey,
  value: xdr.ScVal,
  liveUntilLedgerSeq = 1_000,
): rpc.Api.LedgerEntryResult {
  return {
    key,
    val: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: key.contractData().contract(),
        key: key.contractData().key(),
        durability: key.contractData().durability(),
        val: value,
      }),
    ),
    liveUntilLedgerSeq,
  };
}

describe("user-paid semantic TTL renewal", () => {
  it("allows only wallet-owned account scopes and deployed semantic methods", () => {
    const source = Keypair.random().publicKey();
    const other = Keypair.random().publicKey();
    expect(
      resolveTtlUserRenewalCall(deployment, source, {
        kind: "stability_deposit",
        branchId: branch.id,
        account: source,
      }),
    ).toMatchObject({
      contractId: branch.contracts.stabilityPool,
      functionName: "extend_depositor_ttl",
    });
    expect(
      resolveTtlUserRenewalCall(deployment, source, {
        kind: "surplus_claim",
        branchId: branch.id,
        account: source,
      }),
    ).toMatchObject({
      contractId: branch.contracts.collateralSurplusPool,
      functionName: "extend_claim_ttl",
    });
    expect(() =>
      resolveTtlUserRenewalCall(deployment, source, {
        kind: "surplus_claim",
        branchId: branch.id,
        account: other,
      }),
    ).toThrow(/must equal the wallet fee source/);
    expect(() =>
      resolveTtlUserRenewalCall(deployment, source, {
        kind: "trove",
        branchId: branch.id,
        troveId: 0,
      }),
    ).toThrow(/positive u32/);
  });

  it("rejects any wallet-envelope change to method, arguments, or footprint", () => {
    const source = Keypair.random().publicKey();
    const call = resolveTtlUserRenewalCall(deployment, source, {
      kind: "trove",
      branchId: branch.id,
      troveId: 7,
    });
    const key = lucentPersistentLedgerKey(branch, { kind: "trove", troveId: 7 });
    const build = (functionName: string, archived = false) => {
      const transactionData = new SorobanDataBuilder().setReadOnly([key]).setReadWrite([]).build();
      if (archived) {
        transactionData.ext(
          new xdr.SorobanTransactionDataExt(
            1,
            new xdr.SorobanResourcesExtV0({ archivedSorobanEntries: [0] }),
          ),
        );
      }
      return new TransactionBuilder(new Account(source, "0"), {
        fee: "100",
        networkPassphrase: deployment.networkPassphrase,
      })
        .setSorobanData(transactionData)
        .addOperation(new Contract(call.contractId).call(functionName, ...call.args))
        .setTimebounds(0, 2_000_000_000)
        .build();
    };
    const expected = {
      sourceAccount: source,
      networkPassphrase: deployment.networkPassphrase,
      sourceSequence: 1n,
      minTime: 0n,
      maxTime: 2_000_000_000n,
      totalFee: 100n,
      contractId: call.contractId,
      functionName: call.functionName,
      args: call.args,
      footprintLedgerKeys: [key.toXDR("base64")],
    };
    expect(() =>
      assertTtlUserRenewalTransactionScope(build(call.functionName), expected),
    ).not.toThrow();
    expect(() => assertTtlUserRenewalTransactionScope(build("extend_ttl"), expected)).toThrow(
      /function changed/,
    );
    expect(() =>
      assertTtlUserRenewalTransactionScope(build(call.functionName), {
        ...expected,
        footprintLedgerKeys: [],
      }),
    ).toThrow(/footprint changed/);
    expect(() =>
      assertTtlUserRenewalTransactionScope(build(call.functionName, true), expected),
    ).toThrow(/must not automatically restore archived entries/);
  });

  it("prepares an unsigned, simulated envelope and exact current position summary", async () => {
    const source = Keypair.random().publicKey();
    const troveId = 7;
    const troveKey = lucentPersistentLedgerKey(branch, { kind: "trove", troveId });
    const ownerKey = lucentPersistentLedgerKey(branch, { kind: "nft_owner", troveId });
    const balanceKey = lucentPersistentLedgerKey(branch, { kind: "nft_balance", owner: source });
    const entries = new Map<string, rpc.Api.LedgerEntryResult>([
      [troveKey.toXDR("base64"), ledgerEntry(troveKey, nativeToScVal(1, { type: "u32" }))],
      [ownerKey.toXDR("base64"), ledgerEntry(ownerKey, Address.fromString(source).toScVal())],
      [balanceKey.toXDR("base64"), ledgerEntry(balanceKey, nativeToScVal(1, { type: "u32" }))],
    ]);
    const transactionData = new SorobanDataBuilder()
      .setReadOnly([troveKey, ownerKey, balanceKey])
      .setReadWrite([])
      .setResourceFee(1_000);
    const calls: string[] = [];
    const server = {
      getAccount: async () => {
        calls.push("getAccount");
        return new Account(source, "0");
      },
      getLatestLedger: async () => {
        calls.push("getLatestLedger");
        return { sequence: 100, closeTime: "2000000000" };
      },
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
        latestLedger: 100,
        entries: keys.flatMap((key) => {
          const entry = entries.get(key.toXDR("base64"));
          return entry ? [entry] : [];
        }),
      }),
      simulateTransaction: async () => {
        calls.push("simulateTransaction");
        return {
          id: "simulation",
          latestLedger: 100,
          events: [],
          _parsed: true,
          transactionData,
          minResourceFee: "1000",
          result: { auth: [], retval: xdr.ScVal.scvVoid() },
          stateChanges: [],
        };
      },
    } as unknown as TtlUserRenewalRpc;
    const builder = new StellarTtlUserRenewalBuilder(deployment, server, {
      inclusionFeeStroops: 100n,
      maximumTransactionFeeStroops: 10_000n,
      transactionTimeoutSeconds: 60,
    });

    const prepared = await builder.prepare(source, {
      kind: "trove",
      branchId: branch.id,
      troveId,
    });
    expect(prepared).toMatchObject({
      sourceAccount: source,
      functionName: "extend_trove_ttl",
      totalFee: 1_100n,
      minimumLiveUntilLedger: 1_000n,
      minimumRemainingLedgers: 900n,
      persistentEntries: expect.arrayContaining([
        expect.objectContaining({ semanticId: `${branch.id}:trove:${troveId}` }),
        expect.objectContaining({ semanticId: `${branch.id}:nft_owner:${troveId}` }),
        expect.objectContaining({ semanticId: `${branch.id}:nft_balance:${source}` }),
      ]),
    });
    expect(prepared.transactionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(prepared.unsignedEnvelopeXdr).toBeTruthy();
    // The close time is sampled once, after the account read and right before simulation.
    expect(calls.slice(0, 3)).toEqual(["getAccount", "getLatestLedger", "simulateTransaction"]);
    // One getLatestLedger observation supplies the close time: maxTime is that close time plus the
    // configured timeout. The server stub has no getLedgers, so a second call would throw.
    const built = TransactionBuilder.fromXDR(
      prepared.unsignedEnvelopeXdr,
      deployment.networkPassphrase,
    );
    if (!(built instanceof Transaction)) throw new Error("expected a plain transaction");
    expect(built.timeBounds).toEqual({ minTime: "0", maxTime: "2000000060" });
    await expect(
      builder.prepare(Keypair.random().publicKey(), {
        kind: "trove",
        branchId: branch.id,
        troveId,
      }),
    ).rejects.toMatchObject({ classification: "not_owner" });
  });
});
