import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../src/liquidation/config/schema.js";
import { evaluateCompatibility } from "../src/liquidation/stellar/compatibility.js";
import { mainnetPriceFailure } from "../src/liquidation/stellar/lucent-reader.js";
import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import { redemptionCompatibility } from "../src/redemption/stellar/supported-deployments.js";
import {
  normalizeBranchManagerRoles,
  type BranchManagerRoleSet,
} from "../src/shared/stellar/reviewed-branch-manager.js";
import {
  CONTRACT_KEYS,
  MAINNET_CONTRACTS,
  SUPPORTED_CONTRACTS,
  contractProfile,
} from "../src/shared/stellar/supported-contracts.js";
import {
  loadTtlReviewedInventorySeed,
  ttlNetworkFingerprint,
} from "../src/ttl/config/inventory-seed.js";
import { loadTtlConfig } from "../src/ttl/config/schema.js";
import { persistentLayoutProvenance } from "../src/ttl/domain/persistent-target.js";

const manifestPath = resolve(import.meta.dirname, "../../deployments/mainnet-xlm.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
  source: { git_commit: string };
  contracts: Record<string, { address: string; wasm_hash: string }>;
};
const keeper = "GCOWL3SM7OMF3R4EEV2REO7FWWJSENXTLP65W4NM4HEJWGGM6ICRV2HK";
const mainnet = {
  LUCENT_ENV: "mainnet",
  LUCENT_DEPLOYMENT_FILE: manifestPath,
  LUCENT_RPC_URLS: "https://mainnet-rpc.example.org/secret-path",
  LUCENT_NETWORK_PASSPHRASE: "Public Global Stellar Network ; September 2015",
} as const;

const manifestKeyByContract = {
  branchManager: "branch_manager",
  troveManager: "trove_manager",
  sortedTroves: "sorted_troves",
  priceFeed: "xlm_usd_price_feed",
  activePool: "active_pool",
  defaultPool: "default_pool",
  collateralSurplusPool: "coll_surplus_pool",
  stabilityPool: "stability_pool",
  borrowerOperations: "borrower_operations",
  collateralRegistry: "collateral_registry",
  starUsdController: "star_usd_controller",
  troveNft: "trove_nft",
} as const;

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe("mainnet deployment manifest", () => {
  it("loads for every keeper with a read-only configuration", () => {
    const liquidation = loadConfig({ ...mainnet, VIEWER_PUBLIC_KEY: keeper });
    expect(liquidation.deployment.sourceCommit).toBe(manifest.source.git_commit);
    expect(liquidation.deployment.networkPassphrase).toBe(mainnet.LUCENT_NETWORK_PASSPHRASE);
    expect(liquidation.runtime.executionEnabled).toBe(false);
    const redemption = loadRedemptionConfig({ ...mainnet, REDEMPTION_VIEWER_PUBLIC_KEY: keeper });
    expect(redemption.deployment.collateralRegistry).toBe(
      manifest.contracts.collateral_registry!.address,
    );
    const ttl = loadTtlConfig(mainnet);
    expect(ttl.deployment.branches).toHaveLength(1);
    expect(ttl.deployment.branches[0]!.artifactHashes.branchManager).toBe(
      manifest.contracts.branch_manager!.wasm_hash,
    );
  });

  it("pins exactly the manifest source commit and wasm hashes", () => {
    expect(MAINNET_CONTRACTS.sourceCommits).toEqual([manifest.source.git_commit]);
    for (const key of CONTRACT_KEYS) {
      expect(MAINNET_CONTRACTS[key].hashes).toEqual([
        manifest.contracts[manifestKeyByContract[key]]!.wasm_hash,
      ]);
    }
  });

  it("keeps the mainnet and Reflector contract sets disjoint", () => {
    const legacy = new Set<string>(CONTRACT_KEYS.flatMap((key) => SUPPORTED_CONTRACTS[key].hashes));
    for (const key of CONTRACT_KEYS) {
      for (const hash of MAINNET_CONTRACTS[key].hashes) expect(legacy.has(hash)).toBe(false);
    }
    expect(contractProfile(manifest.source.git_commit).abi).toBe("mainnet-v1");
    expect(contractProfile(SUPPORTED_CONTRACTS.sourceCommits[0]!).abi).toBe("reflector");
    expect(() => contractProfile(null)).toThrow(/unsupported Lucent source/);
    expect(() => contractProfile("00".repeat(20))).toThrow(/unsupported Lucent source/);
  });
});

describe("mainnet compatibility", () => {
  const { deployment } = loadConfig({ ...mainnet, VIEWER_PUBLIC_KEY: keeper });
  const branch = deployment.branches[0]!;
  const versions = { branchManager: 1, troveManager: 1, sortedTroves: 1, priceFeed: 1 };

  it("verifies the mainnet manifest for liquidation", () => {
    expect(evaluateCompatibility(branch, versions)).toEqual({ status: "verified", reasons: [] });
  });

  it("rejects the legacy version numbers on the mainnet build", () => {
    const result = evaluateCompatibility(branch, { ...versions, branchManager: 12 });
    expect(result.status).toBe("incompatible");
  });

  it("rejects a manifest with one altered hash", () => {
    const altered = {
      ...branch,
      artifactHashes: { ...branch.artifactHashes, stabilityPool: "ab".repeat(32) },
    };
    const result = evaluateCompatibility(altered, versions);
    expect(result.status).toBe("incompatible");
    expect(result.reasons.join(" ")).toContain("unsupported stabilityPool artifact");
  });

  it("rejects an altered source commit", () => {
    const altered = { ...branch, sourceCommit: "00".repeat(20) };
    expect(evaluateCompatibility(altered, versions).status).toBe("incompatible");
  });

  it("selects the mainnet registry pins for redemption and rejects other commits", () => {
    const profile = redemptionCompatibility(manifest.source.git_commit);
    expect(profile.registryVersion).toBe(1);
    expect(profile.contracts).toBe(MAINNET_CONTRACTS);
    expect(() => redemptionCompatibility("00".repeat(20))).toThrow(/unsupported Lucent source/);
    expect(profile.contracts.collateralRegistry.hashes).toEqual([
      manifest.contracts.collateral_registry!.wasm_hash,
    ]);
  });

  it("accepts the mainnet persistent layout and rejects unknown commits for TTL", () => {
    expect(persistentLayoutProvenance("a326aa497d7578ca54ac639895daf32c1f23bf7d")).toBeNull();
    const layout = persistentLayoutProvenance(manifest.source.git_commit);
    expect(layout?.storageVersions.troveManager).toBe(1);
    expect(layout?.semanticUserRenewalMethods.extendDepositorTtl).toBe(true);
    expect(persistentLayoutProvenance("00".repeat(20))).toBeNull();
    expect(persistentLayoutProvenance(null)).toBeNull();
  });

  it("binds a TTL inventory seed to the mainnet source commit and manifest", () => {
    const ttl = loadTtlConfig(mainnet);
    const directory = mkdtempSync(join(tmpdir(), "mainnet-seed-"));
    directories.push(directory);
    const body = {
      schema_version: 1,
      environment: "mainnet",
      network_passphrase_sha256: ttlNetworkFingerprint(ttl.deployment.networkPassphrase),
      manifest_fingerprint: ttl.deployment.manifestFingerprint,
      source_commit: manifest.source.git_commit,
      seed_ledger: "65527323",
      reviewed_at: "2026-11-23T00:00:00.000Z",
      reviewer: "test",
      evidence_sha256: "ab".repeat(32),
      branches: [
        {
          branch_id: "xlm",
          registered_batch_managers: [],
          stability_depositors: [Keypair.random().publicKey()],
          surplus_claimants: [],
        },
      ],
    };
    const file = join(directory, "seed.json");
    const bytes = JSON.stringify(body);
    writeFileSync(file, bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    expect(loadTtlReviewedInventorySeed(file, digest, ttl.deployment).sourceCommit).toBe(
      manifest.source.git_commit,
    );
    const wrong = JSON.stringify({ ...body, source_commit: SUPPORTED_CONTRACTS.sourceCommits[0] });
    writeFileSync(file, wrong);
    expect(() =>
      loadTtlReviewedInventorySeed(
        file,
        createHash("sha256").update(wrong).digest("hex"),
        ttl.deployment,
      ),
    ).toThrow(/source commit/);
  });
});

describe("mainnet ABI normalization", () => {
  const roles = {
    active_pool: "A",
    borrower_operations: "B",
    collateral_registry: "C",
    collateral_surplus_pool: "D",
    default_pool: "E",
    sorted_troves: "F",
    stability_pool: "G",
    star_usd_controller: "H",
    trove_manager: "I",
    trove_nft: "J",
  };

  it("maps the renamed price_feed role onto the legacy field", () => {
    const normalized = normalizeBranchManagerRoles({ ...roles, price_feed: "P" });
    expect(normalized.price_oracle).toBe("P");
    expect("price_feed" in normalized).toBe(false);
    expect(normalizeBranchManagerRoles({ ...roles, price_oracle: "Q" }).price_oracle).toBe("Q");
  });

  it("rejects roles without exactly one price address", () => {
    expect(() => normalizeBranchManagerRoles(roles as unknown as BranchManagerRoleSet)).toThrow();
    expect(() =>
      normalizeBranchManagerRoles({
        ...roles,
        price_feed: "P",
        price_oracle: "Q",
      } as unknown as BranchManagerRoleSet),
    ).toThrow();
  });

  it("describes the frozen-price failure", () => {
    expect(mainnetPriceFailure().message).toContain("terminal failure");
  });
});
