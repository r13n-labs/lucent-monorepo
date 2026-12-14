import { networkFingerprint as ttlNetworkFingerprint } from "../../shared/domain/network-identity.js";
export { ttlNetworkFingerprint };
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

import { Address } from "@stellar/stellar-sdk";
import { z } from "zod";

import type { NormalizedDeployment } from "../../shared/config/deployment-types.js";
import { persistentLayoutProvenance } from "../domain/persistent-target.js";

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const GIT_COMMIT_PATTERN = /^[a-f0-9]{40}$/;
const MAX_SEED_BYTES = 10 * 1024 * 1024;
const MAX_ACTORS_PER_KIND = 100_000;

const actorListSchema = z.array(z.string().min(1)).max(MAX_ACTORS_PER_KIND);

const branchSchema = z
  .object({
    branch_id: z.string().min(1),
    registered_batch_managers: actorListSchema,
    stability_depositors: actorListSchema,
    surplus_claimants: actorListSchema,
  })
  .strict();

const seedSchema = z
  .object({
    schema_version: z.literal(1),
    environment: z.enum(["local", "testnet", "mainnet"]),
    network_passphrase_sha256: z.string().regex(SHA256_PATTERN),
    manifest_fingerprint: z.string().regex(SHA256_PATTERN),
    source_commit: z.string().regex(GIT_COMMIT_PATTERN),
    seed_ledger: z.string().regex(/^\d+$/),
    reviewed_at: z.string().datetime({ offset: true }),
    reviewer: z.string().trim().min(1).max(200),
    evidence_sha256: z.string().regex(SHA256_PATTERN),
    branches: z.array(branchSchema).min(1).max(1_000),
  })
  .strict();

export type TtlReviewedSeedBranch = {
  branchId: string;
  registeredBatchManagers: string[];
  stabilityDepositors: string[];
  surplusClaimants: string[];
};

export type TtlReviewedInventorySeed = {
  schemaVersion: 1;
  fingerprint: string;
  seedLedger: bigint;
  reviewedAt: string;
  reviewer: string;
  evidenceSha256: string;
  sourceCommit: string;
  branches: TtlReviewedSeedBranch[];
};

function validateActors(values: string[], field: string): string[] {
  const unique = new Set<string>();
  for (const value of values) {
    try {
      Address.fromString(value);
    } catch {
      throw new Error(`${field} contains an invalid Soroban address`);
    }
    if (unique.has(value)) throw new Error(`${field} contains duplicate address ${value}`);
    unique.add(value);
  }
  return [...unique].sort();
}

export function loadTtlReviewedInventorySeed(
  path: string,
  expectedSha256: string,
  deployment: NormalizedDeployment,
): TtlReviewedInventorySeed {
  if (!SHA256_PATTERN.test(expectedSha256)) {
    throw new Error("TTL inventory seed fingerprint must be a lowercase SHA-256 digest");
  }
  const size = statSync(path).size;
  if (size > MAX_SEED_BYTES) throw new Error("TTL inventory seed exceeds the 10 MiB limit");
  const source = readFileSync(path);
  const fingerprint = createHash("sha256").update(source).digest("hex");
  if (fingerprint !== expectedSha256) {
    throw new Error("TTL inventory seed fingerprint does not match the configured digest");
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(source.toString("utf8")) as unknown;
  } catch {
    throw new Error("TTL inventory seed is not valid JSON");
  }
  const parsed = seedSchema.parse(decoded);
  if (parsed.environment !== deployment.environment) {
    throw new Error("TTL inventory seed environment does not match the deployment");
  }
  if (parsed.network_passphrase_sha256 !== ttlNetworkFingerprint(deployment.networkPassphrase)) {
    throw new Error("TTL inventory seed network does not match the deployment");
  }
  if (parsed.manifest_fingerprint !== deployment.manifestFingerprint) {
    throw new Error("TTL inventory seed manifest fingerprint does not match the deployment");
  }
  if (
    parsed.source_commit !== deployment.sourceCommit ||
    persistentLayoutProvenance(parsed.source_commit, deployment.localBuild) === null
  ) {
    throw new Error("TTL inventory seed source commit is not the supported deployment source");
  }
  const seedLedger = BigInt(parsed.seed_ledger);
  if (seedLedger > 0xffff_ffffn) throw new Error("TTL inventory seed ledger exceeds u32");

  const expectedBranchIds = [...deployment.branches.map((branch) => branch.id)].sort();
  const actualBranchIds = parsed.branches.map((branch) => branch.branch_id).sort();
  if (
    new Set(actualBranchIds).size !== actualBranchIds.length ||
    actualBranchIds.length !== expectedBranchIds.length ||
    actualBranchIds.some((id, index) => id !== expectedBranchIds[index])
  ) {
    throw new Error("TTL inventory seed must contain each deployment branch exactly once");
  }

  return {
    schemaVersion: 1,
    fingerprint,
    seedLedger,
    reviewedAt: parsed.reviewed_at,
    reviewer: parsed.reviewer,
    evidenceSha256: parsed.evidence_sha256,
    sourceCommit: parsed.source_commit,
    branches: parsed.branches
      .map((branch) => ({
        branchId: branch.branch_id,
        registeredBatchManagers: validateActors(
          branch.registered_batch_managers,
          `${branch.branch_id}.registered_batch_managers`,
        ),
        stabilityDepositors: validateActors(
          branch.stability_depositors,
          `${branch.branch_id}.stability_depositors`,
        ),
        surplusClaimants: validateActors(
          branch.surplus_claimants,
          `${branch.branch_id}.surplus_claimants`,
        ),
      }))
      .sort((left, right) => left.branchId.localeCompare(right.branchId)),
  };
}
