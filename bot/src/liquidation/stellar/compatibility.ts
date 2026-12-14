import { createHash } from "node:crypto";

import { artifactHashes, branchContractProfile } from "../../shared/stellar/supported-contracts.js";
import type { NormalizedBranch } from "../config/types.js";
import type { ContractVersions } from "../ports/lucent-reader.js";
import type { StoredBranchState } from "../ports/state-store.js";

export type CompatibilityResult = {
  status: StoredBranchState["compatibility"];
  reasons: string[];
};

export function approvedCompatibilityFingerprint(branch: NormalizedBranch): string | null {
  let supported;
  try {
    supported = branchContractProfile(branch).contracts;
  } catch {
    return null;
  }
  if (!branch.sourceCommit || !supported.sourceCommits.includes(branch.sourceCommit)) {
    return null;
  }
  const expectedHashes = artifactHashes(supported);
  const keys = Object.keys(expectedHashes) as Array<keyof typeof expectedHashes>;
  for (const key of keys) {
    const actual = branch.artifactHashes[key];
    if (!actual || !expectedHashes[key].includes(actual)) return null;
  }
  return createHash("sha256")
    .update(
      JSON.stringify({
        sourceCommit: branch.sourceCommit,
        collateralDecimals: branch.collateralDecimals,
        debtDecimals: branch.debtDecimals,
        contracts: Object.fromEntries(keys.map((key) => [key, branch.contracts[key]])),
        artifactHashes: Object.fromEntries(keys.map((key) => [key, branch.artifactHashes[key]])),
      }),
    )
    .digest("hex");
}

export function evaluateCompatibility(
  branch: NormalizedBranch,
  versions: ContractVersions,
): CompatibilityResult {
  const reasons: string[] = [];
  let supported;
  try {
    supported = branchContractProfile(branch).contracts;
  } catch {
    return {
      status: "incompatible",
      reasons: [`unsupported Lucent source commit ${branch.sourceCommit ?? "missing"}`],
    };
  }
  if (versions.branchManager !== supported.branchManager.version) {
    reasons.push(`unsupported BranchManager version ${versions.branchManager}`);
  }
  if (versions.troveManager !== supported.troveManager.version) {
    reasons.push(`unsupported TroveManager version ${versions.troveManager}`);
  }
  if (versions.sortedTroves !== supported.sortedTroves.version) {
    reasons.push(`unsupported SortedTroves version ${versions.sortedTroves}`);
  }
  if (!supported.priceFeed.versions.includes(versions.priceFeed)) {
    reasons.push(`unsupported price-feed version ${versions.priceFeed}`);
  }

  const expectedHashes = artifactHashes(supported);
  let presentHashes = 0;
  for (const key of Object.keys(expectedHashes) as Array<keyof typeof expectedHashes>) {
    const actual = branch.artifactHashes[key];
    if (!actual) continue;
    presentHashes += 1;
    if (!expectedHashes[key].includes(actual)) {
      reasons.push(`unsupported ${key} artifact ${actual}`);
    }
  }

  if (presentHashes > 0 && !branch.sourceCommit) {
    reasons.push("artifact fingerprints are present without a Lucent source commit");
  } else if (branch.sourceCommit && !supported.sourceCommits.includes(branch.sourceCommit)) {
    reasons.push(`unsupported Lucent source commit ${branch.sourceCommit}`);
  }

  if (reasons.length > 0) return { status: "incompatible", reasons };
  if (presentHashes === Object.keys(expectedHashes).length) {
    return { status: "verified", reasons: [] };
  }
  return {
    status: "read-compatible",
    reasons: [
      "artifact fingerprints are incomplete; direct on-chain Wasm verification is required for execution",
    ],
  };
}
