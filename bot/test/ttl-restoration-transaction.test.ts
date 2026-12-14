import { resolve } from "node:path";

import {
  Account,
  Contract,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import {
  type TtlRestorationPlan,
  ttlRestorationFingerprint,
} from "../src/ttl/domain/restoration-plan.js";
import type { TtlObservation } from "../src/ttl/domain/ttl-target.js";
import type { TtlRestorationRpc } from "../src/ttl/stellar/restoration-planner.js";
import {
  StellarTtlRestorationPlanner,
  assertRestorationTransactionScope,
} from "../src/ttl/stellar/restoration-planner.js";

const deployment = loadDeploymentManifest(
  resolve(import.meta.dirname, "fixtures/local-deployment.json"),
  {
    environment: "local",
    rpcUrls: [],
    submitRpcUrl: null,
    networkPassphrase: null,
    horizonUrl: null,
  },
);
const ledgerKey = new Contract(deployment.nativeXlmSac).getFootprint();

function transaction(source: string, readOnly = false, automaticRestore = false) {
  const transactionData = new SorobanDataBuilder()
    .setReadOnly(readOnly ? [ledgerKey] : [])
    .setReadWrite(readOnly ? [] : [ledgerKey])
    .build();
  if (automaticRestore) {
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
    .addOperation(Operation.restoreFootprint({}))
    .setTimebounds(0, 2_000_000_000)
    .build();
}

function target(): TtlObservation {
  return {
    id: "asset:native",
    kind: "asset_instance",
    ledgerKeyXdr: ledgerKey.toXDR("base64"),
    contractId: deployment.nativeXlmSac,
    wasmHash: null,
    roles: ["native_xlm_sac"],
    branchIds: [],
    expectedWasmHash: null,
    latestLedger: 100n,
    liveUntilLedger: null,
    remainingLedgers: null,
    state: "missing",
    actualWasmHash: null,
  };
}

function plan(): TtlRestorationPlan {
  const targets = [target()];
  return {
    fingerprint: ttlRestorationFingerprint(targets),
    generatedAt: "2026-09-11T10:00:00.000Z",
    observedAt: "2026-09-11T10:00:00.000Z",
    latestLedger: 100n,
    footprintBytes: Buffer.from(ledgerKey.toXDR("base64"), "base64").length,
    targets,
  };
}

describe("TTL restoration transaction planning", () => {
  it("accepts only one unsigned RestoreFootprintOp with the exact read-write footprint", () => {
    const source = Keypair.random().publicKey();
    const expected = {
      sourceAccount: source,
      networkPassphrase: deployment.networkPassphrase,
      sourceSequence: 1n,
      minTime: 0n,
      maxTime: 2_000_000_000n,
      totalFee: 100n,
      ledgerKeys: [ledgerKey.toXDR("base64")],
    };

    expect(() => assertRestorationTransactionScope(transaction(source), expected)).not.toThrow();
    expect(() => assertRestorationTransactionScope(transaction(source, true), expected)).toThrow(
      /read-write only/,
    );
    expect(() =>
      assertRestorationTransactionScope(transaction(source, false, true), expected),
    ).toThrow(/must not contain an automatic restore list/);
    expect(() =>
      assertRestorationTransactionScope(transaction(source), { ...expected, ledgerKeys: [] }),
    ).toThrow(/footprint changed/);
  });

  it("simulates and returns a non-executable summary without an envelope", async () => {
    const source = Keypair.random().publicKey();
    const transactionData = new SorobanDataBuilder()
      .setReadOnly([])
      .setReadWrite([ledgerKey])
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
      simulateTransaction: async () => {
        calls.push("simulateTransaction");
        return {
          id: "simulation",
          latestLedger: 100,
          events: [],
          _parsed: true,
          transactionData,
          minResourceFee: "1000",
          stateChanges: [],
        };
      },
    } as unknown as TtlRestorationRpc;
    const planner = new StellarTtlRestorationPlanner(deployment, server, source, {
      feePolicy: {
        minimumInclusionFee: 100n,
        percentile: null,
        multiplierBps: 10_000n,
        flatIncrement: 0n,
        maximumTransactionFee: 10_000n,
      },
      transactionTimeoutSeconds: 60,
      maxKeysPerTransaction: 10,
      maxFootprintBytes: 1_000,
    });

    const prepared = await planner.prepare(plan());
    // The close time is sampled once, after the account read and right before simulation.
    expect(calls).toEqual(["getAccount", "getLatestLedger", "simulateTransaction"]);
    expect(prepared).toMatchObject({
      mode: "restoration-plan-only",
      fingerprint: plan().fingerprint,
      targetIds: ["asset:native"],
      sourceAccount: source,
      sourceSequence: 1n,
      inclusionFee: 100n,
      resourceFee: 1_000n,
      totalFee: 1_100n,
      simulationLedger: 100n,
      signingAvailable: false,
      submissionAvailable: false,
    });
    expect(prepared.transactionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(prepared.ledgerKeyHashes).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)]);
    expect(Object.hasOwn(prepared, "unsignedEnvelopeXdr")).toBe(false);
  });

  it("fails closed when simulation asks for another restoration transaction", async () => {
    const source = Keypair.random().publicKey();
    const transactionData = new SorobanDataBuilder().setReadOnly([]).setReadWrite([ledgerKey]);
    const server = {
      getAccount: async () => new Account(source, "0"),
      getLatestLedger: async () => ({ sequence: 100, closeTime: "2000000000" }),
      simulateTransaction: async () => ({
        id: "simulation",
        latestLedger: 100,
        events: [],
        _parsed: true,
        transactionData,
        minResourceFee: "1000",
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
        restorePreamble: { minResourceFee: "1000", transactionData },
      }),
    } as unknown as TtlRestorationRpc;
    const planner = new StellarTtlRestorationPlanner(deployment, server, source, {
      feePolicy: {
        minimumInclusionFee: 100n,
        percentile: null,
        multiplierBps: 10_000n,
        flatIncrement: 0n,
        maximumTransactionFee: 10_000n,
      },
      transactionTimeoutSeconds: 60,
      maxKeysPerTransaction: 10,
      maxFootprintBytes: 1_000,
    });

    await expect(planner.prepare(plan())).rejects.toMatchObject({
      classification: "unexpected_restoration_preamble",
    });
  });

  it("rejects a simulation endpoint or result older than the audit", async () => {
    const source = Keypair.random().publicKey();
    const transactionData = new SorobanDataBuilder().setReadOnly([]).setReadWrite([ledgerKey]);
    let endpointLedger = 99;
    const server = {
      getAccount: async () => new Account(source, "0"),
      getLatestLedger: async () => ({ sequence: endpointLedger, closeTime: "2000000000" }),
      simulateTransaction: async () => ({
        id: "simulation",
        latestLedger: 99,
        events: [],
        _parsed: true,
        transactionData,
        minResourceFee: "1000",
        stateChanges: [],
      }),
    } as unknown as TtlRestorationRpc;
    const planner = new StellarTtlRestorationPlanner(deployment, server, source, {
      feePolicy: {
        minimumInclusionFee: 100n,
        percentile: null,
        multiplierBps: 10_000n,
        flatIncrement: 0n,
        maximumTransactionFee: 10_000n,
      },
      transactionTimeoutSeconds: 60,
      maxKeysPerTransaction: 10,
      maxFootprintBytes: 1_000,
    });

    await expect(planner.prepare(plan())).rejects.toMatchObject({
      classification: "invalid_scope",
      message: expect.stringMatching(/RPC predates the audit ledger/),
    });

    endpointLedger = 100;
    await expect(planner.prepare(plan())).rejects.toMatchObject({
      classification: "invalid_scope",
      message: expect.stringMatching(/result predates the audit ledger/),
    });
  });
});
