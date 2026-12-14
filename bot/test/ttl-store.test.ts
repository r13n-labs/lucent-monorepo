import { resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import type { TtlReviewedInventorySeed } from "../src/ttl/config/inventory-seed.js";
import type { TtlAuditSnapshot } from "../src/ttl/domain/ttl-target.js";
import { TtlSqliteStore } from "../src/ttl/storage/sqlite-store.js";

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

const snapshot: TtlAuditSnapshot = {
  observedAt: "2026-09-09T00:00:00.000Z",
  latestLedger: 100n,
  staticInventoryComplete: true,
  persistentCoverage: "not-implemented",
  productionReady: false,
  blockers: [],
  targets: [
    {
      id: "code:abcd",
      kind: "contract_code",
      ledgerKeyXdr: "AAAA",
      contractId: null,
      wasmHash: "abcd",
      roles: ["branchManager"],
      branchIds: ["xlm"],
      expectedWasmHash: "abcd",
      actualWasmHash: "abcd",
      latestLedger: 100n,
      liveUntilLedger: 500n,
      remainingLedgers: 400n,
      state: "healthy",
    },
  ],
};

function inventorySeed(actorId: string): TtlReviewedInventorySeed {
  return {
    schemaVersion: 1,
    fingerprint: "ab".repeat(32),
    seedLedger: 50n,
    reviewedAt: "2026-09-10T00:00:00.000Z",
    reviewer: "test-reviewer",
    evidenceSha256: "cd".repeat(32),
    sourceCommit: deployment.sourceCommit ?? "",
    branches: [
      {
        branchId: "xlm",
        registeredBatchManagers: [actorId],
        stabilityDepositors: [],
        surplusClaimants: [],
      },
    ],
  };
}

describe("TTL SQLite store", () => {
  it("persists bigint observations and enforces deployment identity", () => {
    const store = new TtlSqliteStore(":memory:");
    store.initialize(deployment);
    store.saveSnapshot(snapshot);
    expect(store.listTargets()).toEqual(snapshot.targets);
    const batch = {
      fingerprint: "ab".repeat(32),
      extendTo: 1_000,
      footprintBytes: 3,
      targets: snapshot.targets,
    };
    const attempt = store.createAttempt({
      id: "ttl-attempt-1",
      networkFingerprint: "network",
      sourceAccount: "source",
      batch,
      preflight: { ledger: 100n },
    });
    expect(attempt).toMatchObject({ state: "Created", targetIds: ["code:abcd"] });
    store.transitionAttempt(attempt.id, "Simulating");
    store.transitionAttempt(attempt.id, "Simulated", {
      simulationLedger: 101n,
      sourceSequence: 5n,
      minTime: 0n,
      maxTime: 200n,
      inclusionFee: 100n,
      resourceFee: 900n,
      totalFee: 1_000n,
    });
    const abandoned = store.transitionAttempt(attempt.id, "Abandoned");
    expect(abandoned).toMatchObject({ state: "Abandoned", totalFee: 1_000n });
    expect(store.listActiveAttempts("network", "source")).toEqual([]);
    expect(store.listRecentAttempts("network", "source")).toHaveLength(1);
    expect(() =>
      store.initialize({ ...deployment, manifestFingerprint: "different-manifest" }),
    ).toThrow(/identity/);
    store.close();
  });

  it("binds one reviewed seed and atomically persists event discoveries and checkpoints", () => {
    const store = new TtlSqliteStore(":memory:");
    const seededActor = Keypair.random().publicKey();
    const eventActor = Keypair.random().publicKey();
    const seed = inventorySeed(seededActor);
    store.initialize(deployment);
    store.initializeInventorySeed(seed);
    store.initializeInventorySeed(seed);
    expect(store.getInventorySeed()).toMatchObject({
      fingerprint: seed.fingerprint,
      seedLedger: 50n,
    });
    expect(store.listDynamicActors("xlm")).toEqual([
      expect.objectContaining({
        actorId: seededActor,
        kind: "registered_batch_manager",
        lifecycle: "candidate",
        proofLedger: 50n,
      }),
    ]);
    expect(() => store.initializeInventorySeed({ ...seed, fingerprint: "ef".repeat(32) })).toThrow(
      /different inventory seed/,
    );

    const event = {
      id: "event-1",
      ledger: 51n,
      contractId: deployment.branches[0]?.contracts.stabilityPool ?? "",
      transactionHash: "tx-1",
      root: "stability_pool",
      action: "deposit",
      topics: ["stability_pool", "deposit", eventActor],
      processingResult: "relevant" as const,
    };
    const page = {
      branchId: "xlm",
      events: [event],
      discoveries: [
        {
          eventId: event.id,
          kind: "stability_depositor" as const,
          actorId: eventActor,
          proofLedger: event.ledger,
        },
      ],
      checkpoint: {
        cursor: "cursor-1",
        ledger: 51n,
        coverageKind: "reviewed-seed" as const,
        seedFingerprint: seed.fingerprint,
        reconciliationRequired: true,
      },
    };
    store.commitEventPage(page);
    expect(store.getEventCheckpoint("xlm")).toMatchObject({
      cursor: "cursor-1",
      ledger: 51n,
      seedFingerprint: seed.fingerprint,
      reconciliationRequired: true,
      reconciliationRequiredLedger: 51n,
    });
    expect(
      store.markReconciliationComplete({
        branchId: "xlm",
        expectedCursor: "cursor-1",
        proofLedger: 50n,
      }),
    ).toBe(false);
    expect(store.getEventCheckpoint("xlm")?.reconciliationRequired).toBe(true);
    expect(
      store.markReconciliationComplete({
        branchId: "xlm",
        expectedCursor: "cursor-1",
        proofLedger: 51n,
      }),
    ).toBe(true);
    expect(store.getEventCheckpoint("xlm")?.reconciliationRequired).toBe(false);
    expect(store.getEventCheckpoint("xlm")?.reconciliationRequiredLedger).toBeNull();
    expect(store.listDynamicActors("xlm")).toContainEqual(
      expect.objectContaining({
        actorId: eventActor,
        kind: "stability_depositor",
        lifecycle: "candidate",
      }),
    );

    store.updateDynamicActor({
      branchId: "xlm",
      kind: "stability_depositor",
      actorId: eventActor,
      lifecycle: "active",
      proofLedger: 52n,
    });
    store.commitEventPage(page);
    expect(store.listDynamicActors("xlm")).toContainEqual(
      expect.objectContaining({ actorId: eventActor, lifecycle: "active", proofLedger: 52n }),
    );
    expect(() =>
      store.commitEventPage({
        ...page,
        checkpoint: { ...page.checkpoint, cursor: "older", ledger: 49n },
      }),
    ).toThrow(/cannot move backwards/);
    store.close();
  });

  it("starts paused, binds controls to policy, and accounts on-chain fees once", () => {
    const store = new TtlSqliteStore(":memory:");
    store.initialize(deployment);
    const firstPolicy = "11".repeat(32);
    expect(store.bindControlPolicy(firstPolicy)).toMatchObject({
      paused: true,
      policyFingerprint: firstPolicy,
      lastAction: "policy-change-auto-pause",
    });
    expect(store.setPaused(false, firstPolicy).paused).toBe(false);
    expect(store.bindControlPolicy(firstPolicy).paused).toBe(false);
    const secondPolicy = "22".repeat(32);
    expect(store.bindControlPolicy(secondPolicy)).toMatchObject({
      paused: true,
      lastAction: "policy-change-auto-pause",
    });

    const attempt = store.createAttempt({
      id: "cost-attempt",
      networkFingerprint: "network",
      sourceAccount: "source",
      batch: {
        fingerprint: "33".repeat(32),
        extendTo: 1_000,
        footprintBytes: 4,
        targets: snapshot.targets,
      },
      preflight: {},
    });
    store.transitionAttempt(attempt.id, "Simulating");
    store.transitionAttempt(attempt.id, "Simulated", {
      simulationLedger: 101n,
      sourceSequence: 1n,
      minTime: 0n,
      maxTime: 1_000n,
      inclusionFee: 100n,
      resourceFee: 900n,
      totalFee: 1_000n,
    });
    store.transitionAttempt(attempt.id, "Signed", {
      signedEnvelopeXdr: "AAAA",
      transactionHash: "44".repeat(32),
    });
    store.transitionAttempt(attempt.id, "SendStarted");
    store.transitionAttempt(attempt.id, "Failed", { actualFeeStroops: 500n });
    expect(store.getSpendSince("2000-01-01T00:00:00.000Z")).toEqual({
      since: "2000-01-01T00:00:00.000Z",
      transactionCount: 1,
      entryCount: 1,
      feeStroops: 500n,
    });
    store.close();
  });

  it("enforces one active renewal attempt per network and signer", () => {
    const store = new TtlSqliteStore(":memory:");
    store.initialize(deployment);
    const batch = {
      fingerprint: "55".repeat(32),
      extendTo: 1_000,
      footprintBytes: 4,
      targets: snapshot.targets,
    };
    store.createAttempt({
      id: "active-one",
      networkFingerprint: "network",
      sourceAccount: "source",
      batch,
      preflight: {},
    });
    expect(() =>
      store.createAttempt({
        id: "active-two",
        networkFingerprint: "network",
        sourceAccount: "source",
        batch,
        preflight: {},
      }),
    ).toThrow(/UNIQUE constraint failed/);
    store.close();
  });
});
