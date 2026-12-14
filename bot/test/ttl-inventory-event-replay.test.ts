import { resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import type { TtlReviewedInventorySeed } from "../src/ttl/config/inventory-seed.js";
import type { TtlPersistentEventPage } from "../src/ttl/ports/persistent-event-source.js";
import { TtlInventoryEventReplay } from "../src/ttl/services/inventory-event-replay.js";
import { classifyTtlPersistentEvent } from "../src/ttl/stellar/persistent-event-source.js";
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
function firstBranch() {
  const value = deployment.branches[0];
  if (!value) throw new Error("test deployment has no branch");
  return value;
}

const branch = firstBranch();

function seed(): TtlReviewedInventorySeed {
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

describe("TTL persistent inventory event replay", () => {
  it("classifies only expected contract/topic pairs", () => {
    const actor = Keypair.random().publicKey();
    expect(
      classifyTtlPersistentEvent(
        branch.contracts.borrowerOperations,
        ["interest", "batch_manager", actor],
        branch,
      ),
    ).toEqual({
      discovery: { kind: "registered_batch_manager", actorId: actor },
      requiresStateReconciliation: false,
    });
    expect(
      classifyTtlPersistentEvent(
        branch.contracts.troveManager,
        ["interest", "batch_manager", actor],
        branch,
      ).discovery,
    ).toBeNull();
    expect(
      classifyTtlPersistentEvent(branch.contracts.troveManager, ["trove", "updated", "7"], branch)
        .requiresStateReconciliation,
    ).toBe(true);
    expect(
      classifyTtlPersistentEvent(
        branch.contracts.stabilityPool,
        ["stability_pool", "offset"],
        branch,
      ).requiresStateReconciliation,
    ).toBe(true);
    expect(() =>
      classifyTtlPersistentEvent(
        branch.contracts.stabilityPool,
        ["stability_pool", "deposit", "bad"],
        branch,
      ),
    ).toThrow(/invalid actor/);
  });

  it("starts after the reviewed seed and atomically advances actor state with its cursor", async () => {
    const store = new TtlSqliteStore(":memory:");
    store.initialize(deployment);
    const reviewedSeed = seed();
    store.initializeInventorySeed(reviewedSeed);
    const actor = Keypair.random().publicKey();
    const queries: unknown[] = [];
    const event = {
      id: "event-51",
      ledger: 51n,
      contractId: branch.contracts.stabilityPool,
      transactionHash: "tx-51",
      root: "stability_pool",
      action: "deposit",
      topics: ["stability_pool", "deposit", actor],
      processingResult: "relevant" as const,
    };
    const page: TtlPersistentEventPage = {
      events: [event],
      discoveries: [
        {
          eventId: event.id,
          kind: "stability_depositor",
          actorId: actor,
          proofLedger: event.ledger,
        },
      ],
      cursor: "cursor-51",
      checkpointLedger: 60n,
      latestLedger: 60n,
      oldestLedger: 20n,
      fullPage: false,
      requiresStateReconciliation: false,
    };
    const replay = new TtlInventoryEventReplay(
      {
        readPage: async (_branch, query) => {
          queries.push(query);
          return page;
        },
      },
      store,
      2,
    );

    await expect(replay.replay(branch)).resolves.toMatchObject({
      caughtUp: true,
      checkpointLedger: 60n,
      events: 1,
      pages: 1,
    });
    expect(queries).toEqual([{ startLedger: 51n }]);
    expect(store.getEventCheckpoint(branch.id)).toMatchObject({
      cursor: "cursor-51",
      ledger: 60n,
      coverageKind: "reviewed-seed",
      seedFingerprint: reviewedSeed.fingerprint,
    });
    expect(store.listDynamicActors(branch.id)).toContainEqual(
      expect.objectContaining({
        actorId: actor,
        lifecycle: "candidate",
        proofLedger: 51n,
      }),
    );
    store.close();
  });

  it("refuses to invent complete event history without a deployment origin", async () => {
    const store = new TtlSqliteStore(":memory:");
    store.initialize(deployment);
    const replay = new TtlInventoryEventReplay(
      { readPage: async () => Promise.reject(new Error("must not query")) },
      store,
      1,
    );
    await expect(replay.replay(branch)).rejects.toThrow(
      /neither complete-history.*nor a reviewed/i,
    );
    store.close();
  });

  it("accepts a deployment-pinned cursor as the complete-history origin", async () => {
    const store = new TtlSqliteStore(":memory:");
    store.initialize(deployment);
    const queries: unknown[] = [];
    const cursorBranch = {
      ...branch,
      initialEventLedger: null,
      initialEventCursor: "origin-cursor",
    };
    const replay = new TtlInventoryEventReplay(
      {
        readPage: async (_branch, query) => {
          queries.push(query);
          return {
            events: [],
            discoveries: [],
            cursor: "current-cursor",
            checkpointLedger: 60n,
            latestLedger: 60n,
            oldestLedger: 20n,
            fullPage: false,
            requiresStateReconciliation: false,
          };
        },
      },
      store,
      1,
    );

    await expect(replay.replay(cursorBranch)).resolves.toMatchObject({ caughtUp: true });
    expect(queries).toEqual([{ cursor: "origin-cursor" }]);
    expect(store.getEventCheckpoint(branch.id)).toMatchObject({
      coverageKind: "complete-history",
      cursor: "current-cursor",
      ledger: 60n,
    });
    store.close();
  });
});
