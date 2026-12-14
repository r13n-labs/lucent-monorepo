import type { SanitizedDeployment } from "./types.ts";

/**
 * The public address list served at app.starusd.xyz/deployments/<network>.json
 * for integrators. Generated from the manifest by the sync script so it cannot
 * drift: contracts in manifest order, then the two asset contracts.
 */
export function publishedDeployment(
  network: string,
  manifest: Record<string, unknown>,
  sanitized: SanitizedDeployment,
): Record<string, unknown> {
  const contracts: Record<string, string> = {};
  const raw = manifest.contracts as Record<string, unknown>;
  for (const [key, entry] of Object.entries(raw)) {
    const address = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>).address : undefined;
    if (typeof address === "string") contracts[key] = address;
  }
  contracts.native_xlm_sac = sanitized.assets.native_xlm_sac;
  contracts.star_usd_sac = sanitized.assets.star_usd.sac;
  const source = manifest.source as Record<string, unknown> | undefined;
  return {
    network,
    contracts_source_commit: typeof source?.git_commit === "string" ? source.git_commit : null,
    contract_count: Object.keys(contracts).length,
    contracts,
    star_usd_classic_asset: sanitized.assets.star_usd.classic_asset,
    indexer_graphql: sanitized.indexer?.url ?? null,
  };
}
