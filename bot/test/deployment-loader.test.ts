import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import { branchContractProfile, CONTRACT_KEYS } from "../src/shared/stellar/supported-contracts.js";
import { persistentLayoutProvenance } from "../src/ttl/domain/persistent-target.js";

const fixtures = resolve(import.meta.dirname, "fixtures");
const bundledTestnet = resolve(import.meta.dirname, "../config/testnet-xlm.json");

describe("deployment loader", () => {
  it("allows current local builds only on loopback Standalone networks", () => {
    const raw = JSON.parse(readFileSync(resolve(fixtures, "local-deployment.json"), "utf8"));
    raw.local_build = true;
    raw.source = { git_commit: "ab".repeat(20) };
    const directory = mkdtempSync(resolve(tmpdir(), "lucent-local-build-"));
    const path = resolve(directory, "deployment.json");
    const overrides = {
      environment: "local" as "local" | "testnet" | "mainnet",
      rpcUrls: [] as string[],
      submitRpcUrl: null as string | null,
      networkPassphrase: null as string | null,
      horizonUrl: null as string | null,
    };
    const load = () => {
      writeFileSync(path, JSON.stringify(raw));
      return loadDeploymentManifest(path, overrides);
    };
    try {
      const deployment = load();
      const branch = deployment.branches[0]!;
      expect(branch.localBuild).toBe(true);
      expect(() => branchContractProfile(branch)).toThrow(/local build omits/);
      branch.artifactHashes = Object.fromEntries(
        CONTRACT_KEYS.map((key) => [key, "cd".repeat(32)]),
      );
      expect(branchContractProfile(branch).contracts.branchManager.hashes).toEqual([
        "cd".repeat(32),
      ]);
      expect(
        persistentLayoutProvenance(branch.sourceCommit, branch.localBuild)?.storageVersions
          .troveManager,
      ).toBe(1);
      expect(persistentLayoutProvenance(branch.sourceCommit)).toBeNull();
      expect(() => branchContractProfile({ ...branch, localBuild: false })).toThrow(/unsupported/);

      for (const field of ["rpcUrls", "submitRpcUrl", "horizonUrl"] as const) {
        Object.assign(overrides, {
          [field]: field === "rpcUrls" ? ["https://rpc.example.test"] : "https://rpc.example.test",
        });
        expect(load).toThrow(/loopback Standalone/);
        Object.assign(overrides, { [field]: field === "rpcUrls" ? [] : null });
      }
      raw.network.passphrase = "Test SDF Network ; September 2015";
      expect(load).toThrow(/loopback Standalone/);
      raw.network.name = "testnet";
      overrides.environment = "testnet";
      overrides.rpcUrls = ["https://soroban-testnet.stellar.org"];
      raw.network.horizon_url = "https://horizon-testnet.stellar.org";
      expect(load).toThrow(/loopback Standalone/);
      raw.network.name = "public";
      raw.network.passphrase = "Public Global Stellar Network ; September 2015";
      overrides.environment = "mainnet";
      expect(load).toThrow(/loopback Standalone/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["test/fixtures/testnet-deployment.json", "testnet-xlm.json"],
    ["../deployments/testnet-xlm.json", "production-xlm-reflector-redstone.json"],
  ])("accepts the deployment script's schema with %s", (manifest, profile) => {
    const root = resolve(import.meta.dirname, "..");
    const original = resolve(root, manifest);
    const raw = JSON.parse(readFileSync(original, "utf8"));
    const script = readFileSync(resolve(root, "../scripts/testnet/deploy.sh"), "utf8");
    const schemaVersion = Number(script.match(/^\s*schema_version:\s*(\d+),$/m)?.[1]);
    expect(Number.isInteger(schemaVersion)).toBe(true);
    const overrides = {
      environment: "testnet" as const,
      rpcUrls: ["https://soroban-testnet.stellar.org"],
      submitRpcUrl: null,
      networkPassphrase: "Test SDF Network ; September 2015",
      horizonUrl: null,
    };
    const expected = loadDeploymentManifest(original, overrides);
    raw.schema_version = schemaVersion;
    raw.price_feed = JSON.parse(
      readFileSync(resolve(root, "../config/branches", profile), "utf8"),
    ).price_feed;
    const directory = mkdtempSync(resolve(tmpdir(), "lucent-manifest-"));
    const path = resolve(directory, "deployment.json");
    const load = () => {
      writeFileSync(path, JSON.stringify(raw));
      return loadDeploymentManifest(path, overrides);
    };
    try {
      const deployment = load();
      expect(deployment).toEqual({
        ...expected,
        schemaVersion,
        manifestPath: path,
        manifestFingerprint: expect.any(String),
      });
      expect(deployment.manifestFingerprint).not.toBe(expected.manifestFingerprint);
      raw.schema_version = 999;
      expect(load).toThrow("unsupported Lucent deployment schema_version: 999");
      raw.schema_version = schemaVersion;
      raw.artifacts = { ...raw.artifacts, branch_manager: "invalid" };
      expect(load).toThrow("artifacts.branch_manager must be a lowercase 32-byte hex digest");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("loads the real Reflector testnet deployment with its reviewed artifact evidence", () => {
    const deployment = loadDeploymentManifest(
      resolve(import.meta.dirname, "../../deployments/testnet-xlm.json"),
      {
        environment: "testnet",
        rpcUrls: ["https://soroban-testnet.stellar.org"],
        submitRpcUrl: null,
        networkPassphrase: "Test SDF Network ; September 2015",
        horizonUrl: "https://horizon-testnet.stellar.org",
      },
    );
    expect(deployment.schemaVersion).toBe(12);
    expect(deployment.branches[0]?.contracts.priceFeed).toBe(
      "CA4O3ENGB4F3G3CDZQBG5NIAQ6YU62BM7BDUK6CGIY632SV7DORJDCI5",
    );
    expect(deployment.branches[0]?.artifactHashes.priceFeed).toBe(
      "50675fb06f87e40314457539f59db59b5bfb4105f64c3cef82ebb1aeb1d2d7be",
    );
    expect(deployment.starUsd.issuer).toBe(
      "GCWVW3C7SE6QG2ITIC6BD4M4X4WGLW7XIT7AKEALOBXVY7NMSF35WZED",
    );
  });

  it("normalizes the Lucent local schema", () => {
    const deployment = loadDeploymentManifest(resolve(fixtures, "local-deployment.json"), {
      environment: "local",
      rpcUrls: [],
      submitRpcUrl: null,
      networkPassphrase: null,
      horizonUrl: null,
    });
    expect(deployment.schemaVersion).toBe(1);
    expect(deployment.rpcUrls).toEqual(["http://localhost:8000/soroban/rpc"]);
    expect(deployment.branches[0]?.contracts.sortedTroves).toMatch(/^C/);
    expect(deployment.branches[0]?.artifactHashes).toEqual({});
    expect(deployment.starUsd.code).toBe("starUSD");
    expect(deployment.starUsd.issuer).toBe(
      "GD6LDIZNSF2DBJODH7IUBSJVO6EDBE6VAEENJ3ID3A65LLAU36BWZ4OM",
    );
  });

  it("normalizes the Lucent testnet schema and artifact evidence", () => {
    const deployment = loadDeploymentManifest(resolve(fixtures, "testnet-deployment.json"), {
      environment: "testnet",
      rpcUrls: ["https://soroban-testnet.stellar.org"],
      submitRpcUrl: null,
      networkPassphrase: "Test SDF Network ; September 2015",
      horizonUrl: "https://horizon-testnet.stellar.org",
    });
    expect(deployment.schemaVersion).toBe(12);
    expect(deployment.sourceCommit).toBe("5af12d1a45b538f63cda9df142c8234e327876f1");
    expect(deployment.branches[0]?.artifactHashes.branchManager).toBe(
      "9dd90ed0be4c9c8628aaaad6f68f7e17fe555f65743299263c692a0bfab30f14",
    );
    expect(deployment.collateralRegistry).toBe(
      "CBKGNHHPFUZJDJOHRKABJISBU27GYRJNXJFFIKNFON7DUOCSPJUHE57R",
    );
    expect(deployment.branchRegistrationCoordinator).toBe(
      "CCYDUPQ5EOUCHWSGWSAOJRG234O446FVH6P3LDDIHY5FVPPZYUZCJ6US",
    );
    expect(deployment.branchRegistrationCoordinatorWasmHash).toBe(
      "df0ca19c6582a041a767db6c1cbbfb5df8f950b3a889190cdd420c36d81bc2d6",
    );
    expect(deployment.starUsd).toEqual({
      sac: "CD22BZ2G26OD6WK5TBTCSOQOKW5S356B6HZ42UUG5325AFBSQBAX7UQR",
      code: "starUSD",
      issuer: "GCWVW3C7SE6QG2ITIC6BD4M4X4WGLW7XIT7AKEALOBXVY7NMSF35WZED",
      decimals: 7,
    });
  });

  it("loads the bundled monitor-only testnet deployment", () => {
    const deployment = loadDeploymentManifest(bundledTestnet, {
      environment: "testnet",
      rpcUrls: ["https://soroban-testnet.stellar.org"],
      submitRpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: "Test SDF Network ; September 2015",
      horizonUrl: "https://horizon-testnet.stellar.org",
    });
    expect(deployment.branches).toHaveLength(1);
    expect(deployment.branches[0]?.contracts.branchManager).toBe(
      "CAQ2GNE7Z42AB5WFJUU65UNZWYMZDFNV4GGCIRXNLZKEALD3TRJCWOFO",
    );
    expect(deployment.branches[0]?.artifactHashes.priceFeed).toBe(
      "50675fb06f87e40314457539f59db59b5bfb4105f64c3cef82ebb1aeb1d2d7be",
    );
  });

  it("rejects credentials embedded in RPC URLs", () => {
    expect(() =>
      loadDeploymentManifest(resolve(fixtures, "testnet-deployment.json"), {
        environment: "testnet",
        rpcUrls: ["https://token@example.com/rpc"],
        submitRpcUrl: null,
        networkPassphrase: "Test SDF Network ; September 2015",
        horizonUrl: null,
      }),
    ).toThrow(/embedded credentials/);
  });

  it("rejects duplicate RPC endpoints after URL normalization", () => {
    expect(() =>
      loadDeploymentManifest(resolve(fixtures, "testnet-deployment.json"), {
        environment: "testnet",
        rpcUrls: ["https://rpc.example.test", "https://rpc.example.test/"],
        submitRpcUrl: null,
        networkPassphrase: "Test SDF Network ; September 2015",
        horizonUrl: null,
      }),
    ).toThrow(/unique endpoints/);
  });

  it("rejects query credentials in RPC URLs", () => {
    expect(() =>
      loadDeploymentManifest(resolve(fixtures, "testnet-deployment.json"), {
        environment: "testnet",
        rpcUrls: ["https://rpc.example.test/rpc?token=secret"],
        submitRpcUrl: null,
        networkPassphrase: "Test SDF Network ; September 2015",
        horizonUrl: null,
      }),
    ).toThrow(/query parameters/);
  });
});
