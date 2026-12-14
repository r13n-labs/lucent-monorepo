import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import {
  loadTtlReviewedInventorySeed,
  ttlNetworkFingerprint,
} from "../src/ttl/config/inventory-seed.js";
import { loadTtlConfig } from "../src/ttl/config/schema.js";

const manifest = resolve(import.meta.dirname, "fixtures/testnet-deployment.json");
const deployment = loadTtlConfig({
  LUCENT_ENV: "testnet",
  LUCENT_DEPLOYMENT_FILE: manifest,
  LUCENT_RPC_URLS: "https://soroban-testnet.stellar.org",
  LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
}).deployment;

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

function seed(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    environment: "testnet",
    network_passphrase_sha256: ttlNetworkFingerprint(deployment.networkPassphrase),
    manifest_fingerprint: deployment.manifestFingerprint,
    source_commit: deployment.sourceCommit,
    seed_ledger: "1234",
    reviewed_at: "2026-09-10T12:00:00.000Z",
    reviewer: "release-review@example.com",
    evidence_sha256: "ab".repeat(32),
    branches: [
      {
        branch_id: "xlm",
        registered_batch_managers: [Keypair.random().publicKey()],
        stability_depositors: [],
        surplus_claimants: [],
      },
    ],
    ...overrides,
  };
}

function writeSeed(value: unknown): { path: string; digest: string } {
  const directory = mkdtempSync(join(tmpdir(), "lucent-ttl-seed-"));
  directories.push(directory);
  const path = join(directory, "seed.json");
  const source = JSON.stringify(value);
  writeFileSync(path, source, { mode: 0o600 });
  return { path, digest: createHash("sha256").update(source).digest("hex") };
}

describe("TTL reviewed inventory seed", () => {
  it("accepts and normalizes a digest-pinned seed bound to the deployment", () => {
    const first = Keypair.random().publicKey();
    const second = Keypair.random().publicKey();
    const file = writeSeed(
      seed({
        branches: [
          {
            branch_id: "xlm",
            registered_batch_managers: [second, first],
            stability_depositors: [],
            surplus_claimants: [],
          },
        ],
      }),
    );

    const loaded = loadTtlReviewedInventorySeed(file.path, file.digest, deployment);

    expect(loaded.fingerprint).toBe(file.digest);
    expect(loaded.seedLedger).toBe(1234n);
    expect(loaded.branches[0]?.registeredBatchManagers).toEqual([first, second].sort());
  });

  it("rejects tampering before parsing the seed", () => {
    const file = writeSeed("not-json");
    expect(() => loadTtlReviewedInventorySeed(file.path, "00".repeat(32), deployment)).toThrow(
      /fingerprint does not match/,
    );
  });

  it("rejects a seed bound to another manifest", () => {
    const file = writeSeed(seed({ manifest_fingerprint: "00".repeat(32) }));
    expect(() => loadTtlReviewedInventorySeed(file.path, file.digest, deployment)).toThrow(
      /manifest fingerprint/,
    );
  });

  it("rejects duplicate or malformed actor addresses", () => {
    const address = Keypair.random().publicKey();
    const duplicate = writeSeed(
      seed({
        branches: [
          {
            branch_id: "xlm",
            registered_batch_managers: [address, address],
            stability_depositors: [],
            surplus_claimants: [],
          },
        ],
      }),
    );
    expect(() =>
      loadTtlReviewedInventorySeed(duplicate.path, duplicate.digest, deployment),
    ).toThrow(/duplicate address/);

    const malformed = writeSeed(
      seed({
        branches: [
          {
            branch_id: "xlm",
            registered_batch_managers: [],
            stability_depositors: ["invalid"],
            surplus_claimants: [],
          },
        ],
      }),
    );
    expect(() =>
      loadTtlReviewedInventorySeed(malformed.path, malformed.digest, deployment),
    ).toThrow(/invalid Soroban address/);
  });
});
