import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import type { TtlReviewedInventorySeed } from "../src/ttl/config/inventory-seed.js";
import { LUCENT_PERSISTENT_LAYOUT_PROVENANCE } from "../src/ttl/domain/persistent-target.js";
import type { TtlEventReplayResult } from "../src/ttl/services/inventory-event-replay.js";
import { TtlPersistentInventoryService } from "../src/ttl/services/persistent-inventory-service.js";
import type { BranchPersistentInventoryRead } from "../src/ttl/stellar/persistent-inventory-reader.js";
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
function deploymentBranch() {
  const value = deployment.branches[0];
  if (!value) throw new Error("test deployment has no branch");
  return value;
}

const branch = deploymentBranch();

function reviewedSeed(): TtlReviewedInventorySeed {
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
        branchId: branch.id,
        registeredBatchManagers: [],
        stabilityDepositors: [],
        surplusClaimants: [],
      },
    ],
  };
}

function readResult(): BranchPersistentInventoryRead {
  return {
    branchId: branch.id,
    proofLedger: 100n,
    storageVersions: { ...LUCENT_PERSISTENT_LAYOUT_PROVENANCE.storageVersions },
    troveReconciliationComplete: true,
    blockers: [],
    targets: [],
    actorUpdates: [],
  };
}

describe("TTL persistent inventory convergence", () => {
  it("fails closed when neither a reviewed seed nor complete history is configured", async () => {
    const store = new TtlSqliteStore(":memory:");
    store.initialize(deployment);
    const service = new TtlPersistentInventoryService(
      deployment,
      store,
      { replay: async () => Promise.reject(new Error("must not replay")) },
      { readBranch: async () => readResult() },
      20n,
    );
    await expect(service.refresh()).resolves.toMatchObject({
      complete: false,
      targets: [],
      blockers: [expect.stringMatching(/reviewed seed or complete event-history origin/)],
    });
    store.close();
  });

  it("publishes inventory only after event coverage reaches the reconciliation proof", async () => {
    const store = new TtlSqliteStore(":memory:");
    store.initialize(deployment);
    const seed = reviewedSeed();
    store.initializeInventorySeed(seed);
    const replay = async (): Promise<TtlEventReplayResult> => {
      store.commitEventPage({
        branchId: branch.id,
        events: [],
        discoveries: [],
        checkpoint: {
          cursor: "cursor-100",
          ledger: 100n,
          coverageKind: "reviewed-seed",
          seedFingerprint: seed.fingerprint,
          reconciliationRequired: false,
        },
      });
      return {
        branchId: branch.id,
        pages: 1,
        events: 0,
        latestLedger: 100n,
        checkpointLedger: 100n,
        caughtUp: true,
        requiresStateReconciliation: false,
      };
    };
    const service = new TtlPersistentInventoryService(
      deployment,
      store,
      { replay },
      { readBranch: async () => readResult() },
      20n,
    );
    await expect(service.refresh()).resolves.toMatchObject({
      complete: true,
      proofLedger: 100n,
      blockers: [],
      targets: [],
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    store.close();
  });

  it("keeps a durable reconciliation marker when state RPC is behind its event checkpoint", async () => {
    const store = new TtlSqliteStore(":memory:");
    store.initialize(deployment);
    const seed = reviewedSeed();
    store.initializeInventorySeed(seed);
    const replay = async (): Promise<TtlEventReplayResult> => {
      store.commitEventPage({
        branchId: branch.id,
        events: [],
        discoveries: [],
        checkpoint: {
          cursor: "cursor-100",
          ledger: 100n,
          coverageKind: "reviewed-seed",
          seedFingerprint: seed.fingerprint,
          reconciliationRequired: true,
        },
      });
      return {
        branchId: branch.id,
        pages: 1,
        events: 0,
        latestLedger: 100n,
        checkpointLedger: 100n,
        caughtUp: true,
        requiresStateReconciliation: true,
      };
    };
    const service = new TtlPersistentInventoryService(
      deployment,
      store,
      { replay },
      { readBranch: async () => ({ ...readResult(), proofLedger: 99n }) },
      20n,
    );

    await expect(service.refresh()).resolves.toMatchObject({
      complete: false,
      blockers: [expect.stringMatching(/RPC lagged behind its event checkpoint/)],
    });
    expect(store.getEventCheckpoint(branch.id)?.reconciliationRequired).toBe(true);
    store.close();
  });

  it("treats a deployment-pinned cursor as a valid complete-history origin", async () => {
    const cursorDeployment = {
      ...deployment,
      branches: [{ ...branch, initialEventLedger: null, initialEventCursor: "origin-cursor" }],
    };
    const store = new TtlSqliteStore(":memory:");
    store.initialize(cursorDeployment);
    const replay = async (): Promise<TtlEventReplayResult> => {
      store.commitEventPage({
        branchId: branch.id,
        events: [],
        discoveries: [],
        checkpoint: {
          cursor: "cursor-100",
          ledger: 100n,
          coverageKind: "complete-history",
          seedFingerprint: null,
          reconciliationRequired: false,
        },
      });
      return {
        branchId: branch.id,
        pages: 1,
        events: 0,
        latestLedger: 100n,
        checkpointLedger: 100n,
        caughtUp: true,
        requiresStateReconciliation: false,
      };
    };
    const service = new TtlPersistentInventoryService(
      cursorDeployment,
      store,
      { replay },
      { readBranch: async () => readResult() },
      20n,
    );

    await expect(service.refresh()).resolves.toMatchObject({ complete: true, blockers: [] });
    store.close();
  });
});
