import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import { buildStaticTtlInventory } from "../src/ttl/domain/static-inventory.js";
import { classifyTtl } from "../src/ttl/domain/ttl-target.js";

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

describe("TTL domain", () => {
  it("builds and deduplicates the complete static testnet inventory", () => {
    const inventory = buildStaticTtlInventory(deployment);
    expect(inventory.complete).toBe(true);
    expect(inventory.blockers).toEqual([]);
    expect(inventory.instanceTargets).toHaveLength(15);
    expect(inventory.expectedCodeTargets).toHaveLength(13);

    const nativeSac = inventory.instanceTargets.find(
      (target) => target.contractId === deployment.nativeXlmSac,
    );
    expect(nativeSac?.kind).toBe("asset_instance");
    expect(nativeSac?.roles).toEqual(["collateralSac", "nativeXlmSac"]);
    expect(nativeSac?.branchIds).toEqual(["xlm"]);
    expect(
      inventory.instanceTargets.find((target) =>
        target.roles.includes("branchRegistrationCoordinator"),
      )?.contractId,
    ).toBe(deployment.branchRegistrationCoordinator);
  });

  it("covers the trove NFT renderer's instance and code when the manifest records it", () => {
    const fixture = resolve(import.meta.dirname, "fixtures/testnet-deployment.json");
    const raw = JSON.parse(readFileSync(fixture, "utf8"));
    const renderer = "CCI5D34W3Z5CIEMNV7HYT7RJX4PTUFNO6Q3W4D2R6B76Q4A6O6BT2EOT";
    const wasmHash = "66".repeat(32);
    raw.contracts.trove_nft_renderer = { address: renderer, wasm_hash: wasmHash };
    const path = resolve(mkdtempSync(resolve(tmpdir(), "lucent-manifest-")), "deployment.json");
    writeFileSync(path, JSON.stringify(raw));
    const withRenderer = loadDeploymentManifest(path, {
      environment: "testnet",
      rpcUrls: ["https://soroban-testnet.stellar.org"],
      submitRpcUrl: null,
      networkPassphrase: "Test SDF Network ; September 2015",
      horizonUrl: null,
    });

    const inventory = buildStaticTtlInventory(withRenderer);
    expect(inventory.complete).toBe(true);
    expect(inventory.instanceTargets).toHaveLength(16);
    expect(inventory.expectedCodeTargets).toHaveLength(14);
    const instance = inventory.instanceTargets.find((target) => target.contractId === renderer);
    expect(instance?.roles).toEqual(["troveNftRenderer"]);
    expect(instance?.expectedWasmHash).toBe(wasmHash);
    expect(inventory.expectedCodeTargets.some((target) => target.wasmHash === wasmHash)).toBe(true);
  });

  it("classifies thresholds conservatively at their inclusive boundaries", () => {
    const thresholds = {
      warningLedgers: 300n,
      renewalLedgers: 200n,
      criticalLedgers: 100n,
    };
    expect(classifyTtl(301n, true, thresholds)).toBe("healthy");
    expect(classifyTtl(300n, true, thresholds)).toBe("warning");
    expect(classifyTtl(200n, true, thresholds)).toBe("renewal");
    expect(classifyTtl(100n, true, thresholds)).toBe("critical");
    expect(classifyTtl(null, true, thresholds)).toBe("missing");
    expect(classifyTtl(500n, false, thresholds)).toBe("incompatible");
  });
});
