import { describe, expect, it } from "vitest";
import { contractVersionPolicy, expectedStorageVersions, STORAGE_LAYOUTS } from "../config/storage-layouts";

const baseline = { collateral_registry: 1, trove_manager: 1, sorted_troves: 1 };
const legacy = { collateral_registry: 5, trove_manager: 3, sorted_troves: 2 };

describe("storage layouts", () => {
  it("reads the policy from the manifest, defaulting to legacy like verify.sh", () => {
    expect(contractVersionPolicy("mainnet", { source: { contract_version_policy: "mainnet-v1" } })).toBe("mainnet-v1");
    expect(contractVersionPolicy("testnet", { source: { git_commit: "x" } })).toBe("legacy");
    expect(contractVersionPolicy("testnet", {})).toBe("legacy");
    // Local manifests are built from the current checkout.
    expect(contractVersionPolicy("local", {})).toBe("mainnet-v1");
  });

  it("accepts each policy's own layout", () => {
    expect(expectedStorageVersions("mainnet-v1", baseline)).toEqual(STORAGE_LAYOUTS["mainnet-v1"]);
    expect(expectedStorageVersions("legacy", legacy)).toEqual(STORAGE_LAYOUTS.legacy);
  });

  it("rejects version 1 under the legacy policy: July 2026 TroveManager 1 is another layout", () => {
    expect(expectedStorageVersions("legacy", { ...legacy, trove_manager: 1 })).toMatch(/trove_manager=1 \(expected 3\)/);
    expect(expectedStorageVersions("legacy", baseline)).toMatch(/do not match policy "legacy"/);
  });

  it("checks the three versions together, never one at a time", () => {
    expect(expectedStorageVersions("mainnet-v1", { ...baseline, sorted_troves: 2 })).toMatch(/sorted_troves=2/);
    expect(expectedStorageVersions("mainnet-v1", { collateral_registry: 1, trove_manager: 1 })).toMatch(/sorted_troves=undefined/);
  });

  it("rejects an unknown policy", () => {
    expect(expectedStorageVersions("mainnet-v2", baseline)).toMatch(/Unsupported contract_version_policy/);
  });
});
