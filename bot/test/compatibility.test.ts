import { describe, expect, it } from "vitest";

import {
  approvedCompatibilityFingerprint,
  evaluateCompatibility,
} from "../src/liquidation/stellar/compatibility.js";
import {
  SUPPORTED_CONTRACTS,
  SUPPORTED_ARTIFACT_HASHES,
  CONTRACT_KEYS,
} from "../src/shared/stellar/supported-contracts.js";
import { branch, policy } from "./helpers.js";

describe("compatibility gate", () => {
  it("allows supported versions for monitor-only reads without artifact evidence", () => {
    expect(evaluateCompatibility(branch, policy.versions).status).toBe("read-compatible");
  });

  it("rejects an unknown contract version", () => {
    const result = evaluateCompatibility(branch, { ...policy.versions, branchManager: 13 });
    expect(result.status).toBe("incompatible");
    expect(result.reasons[0]).toContain("BranchManager version 13");
  });

  it.each(["a326aa497d7578ca54ac639895daf32c1f23bf7d", "00".repeat(20), null])(
    "rejects retired or missing source %s even with current hashes",
    (sourceCommit) => {
      const unsupported = {
        ...branch,
        sourceCommit,
        artifactHashes: Object.fromEntries(
          CONTRACT_KEYS.map((key) => [key, SUPPORTED_ARTIFACT_HASHES[key][0]!]),
        ),
      };
      expect(evaluateCompatibility(unsupported, policy.versions).status).toBe("incompatible");
      expect(approvedCompatibilityFingerprint(unsupported)).toBeNull();
    },
  );

  it("verifies a deployment with all reviewed artifact hashes", () => {
    const verified = {
      ...branch,
      sourceCommit: SUPPORTED_CONTRACTS.sourceCommits[0]!,
      artifactHashes: Object.fromEntries(
        CONTRACT_KEYS.map((key) => [key, SUPPORTED_ARTIFACT_HASHES[key][0]!]),
      ) as NonNullable<typeof branch.artifactHashes>,
    };
    expect(evaluateCompatibility(verified, policy.versions).status).toBe("verified");
  });
});
