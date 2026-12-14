import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import {
  LUCENT_PERSISTENT_KINDS,
  type PersistentInventoryProof,
  evaluatePersistentInventory,
} from "../src/ttl/domain/persistent-inventory.js";
import { LUCENT_PERSISTENT_LAYOUT_PROVENANCE } from "../src/ttl/domain/persistent-target.js";
import { createLucentPersistentTarget } from "../src/ttl/stellar/persistent-key-codec.js";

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
const branch = (() => {
  const value = deployment.branches[0];
  if (!value) throw new Error("test deployment has no branch");
  return value;
})();

function proof(overrides: Partial<PersistentInventoryProof> = {}): PersistentInventoryProof {
  return {
    branchId: branch.id,
    sourceCommit: LUCENT_PERSISTENT_LAYOUT_PROVENANCE.sourceCommit,
    proofLedger: 500n,
    storageVersions: { ...LUCENT_PERSISTENT_LAYOUT_PROVENANCE.storageVersions },
    coveredKinds: [...LUCENT_PERSISTENT_KINDS],
    troveReconciliationComplete: true,
    eventCoverage: { kind: "complete-history", fromLedger: 1n, throughLedger: 500n },
    targets: [
      createLucentPersistentTarget({
        branch,
        key: { kind: "trove", troveId: 7 },
        source: "trove-reconciliation",
        lifecycle: "required",
        proofLedger: 500n,
      }),
      createLucentPersistentTarget({
        branch,
        key: { kind: "sorted_node", troveId: 8 },
        source: "trove-reconciliation",
        lifecycle: "retired",
        proofLedger: 500n,
      }),
    ],
    ...overrides,
  };
}

describe("persistent inventory proof", () => {
  it("accepts a complete version-pinned proof and excludes retired entries", () => {
    const result = evaluatePersistentInventory(proof());
    expect(result.complete).toBe(true);
    expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(result.renewalTargets.map((target) => target.id)).toEqual(["xlm:trove:7"]);
  });

  it("fails closed on unknown source or storage versions", () => {
    const result = evaluatePersistentInventory(
      proof({
        sourceCommit: "00".repeat(20),
        storageVersions: {
          ...LUCENT_PERSISTENT_LAYOUT_PROVENANCE.storageVersions,
          stabilityPool: 2,
        },
      }),
    );
    expect(result.complete).toBe(false);
    expect(result.blockers.join(" ")).toMatch(/unsupported Lucent persistent layout/);
    expect(result.blockers.join(" ")).toMatch(/stabilityPool storage version/);
    expect(result.fingerprint).toBeNull();
  });

  it("requires explicit zero-or-more coverage for every persistent category", () => {
    const result = evaluatePersistentInventory(
      proof({
        coveredKinds: LUCENT_PERSISTENT_KINDS.filter((kind) => kind !== "stability_deposit"),
      }),
    );
    expect(result).toMatchObject({ complete: false, fingerprint: null });
    expect(result.blockers).toContain("persistent category stability_deposit is not covered");
  });

  it("requires continuous events or a reviewed seed through the proof ledger", () => {
    const incomplete = evaluatePersistentInventory(
      proof({ eventCoverage: { kind: "incomplete", reason: "RPC retention gap" } }),
    );
    expect(incomplete.complete).toBe(false);
    expect(incomplete.blockers.join(" ")).toContain("RPC retention gap");

    const seeded = evaluatePersistentInventory(
      proof({
        eventCoverage: {
          kind: "reviewed-seed",
          seedLedger: 400n,
          seedFingerprint: "ab".repeat(32),
          eventsThroughLedger: 500n,
        },
      }),
    );
    expect(seeded.complete).toBe(true);

    const cursorOrigin = evaluatePersistentInventory(
      proof({
        eventCoverage: {
          kind: "complete-history",
          fromLedger: null,
          fromCursor: "deployment-origin",
          throughLedger: 500n,
        },
      }),
    );
    expect(cursorOrigin.complete).toBe(true);
  });
});
