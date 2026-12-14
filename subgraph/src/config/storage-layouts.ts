/**
 * Contract storage layouts the indexer can read, keyed by the deployment's
 * `source.contract_version_policy` (scripts/testnet/verify.sh uses the same
 * key and default).
 *
 * A storage version is only meaningful together with its policy. TroveManager
 * and the registry carried version 1 in July 2026 with a different layout;
 * the "mainnet-v1" baseline (06ee30e) reset every contract to 1. SortedTroves
 * had no version before July 22 and never carried 1 before the baseline, so
 * the three are checked together, never one at a time.
 */
export type StorageVersions = {
  collateral_registry: number;
  trove_manager: number;
  sorted_troves: number;
};

export const STORAGE_LAYOUTS: Readonly<Record<string, StorageVersions>> = {
  // Schema 10-12 testnet deployments (Trove terminology, before the baseline).
  legacy: { collateral_registry: 5, trove_manager: 3, sorted_troves: 2 },
  "mainnet-v1": { collateral_registry: 1, trove_manager: 1, sorted_troves: 1 },
};

/** Manifests without a policy predate the baseline, as verify.sh assumes. */
export function contractVersionPolicy(network: string, manifest: Record<string, unknown>): string {
  // Local manifests are always built from the current checkout.
  if (network === "local") return "mainnet-v1";
  const source = manifest.source;
  const policy = typeof source === "object" && source !== null
    ? (source as Record<string, unknown>).contract_version_policy
    : undefined;
  return typeof policy === "string" ? policy : "legacy";
}

/** The versions the deployed instances must carry, or an error message. */
export function expectedStorageVersions(
  policy: string,
  observed: Partial<Record<keyof StorageVersions, unknown>>,
): StorageVersions | string {
  const expected = STORAGE_LAYOUTS[policy];
  if (!expected) return `Unsupported contract_version_policy "${policy}"`;
  const mismatched = (Object.keys(expected) as (keyof StorageVersions)[])
    .filter((role) => Number(observed[role]) !== expected[role])
    .map((role) => `${role}=${String(observed[role])} (expected ${expected[role]})`);
  if (mismatched.length) {
    return `Deployed storage versions do not match policy "${policy}": ${mismatched.join(", ")}`;
  }
  return expected;
}
