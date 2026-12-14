export type SanitizedNetwork = {
  name: string;
  passphrase: string;
  rpc_url: string;
  horizon_url: string;
  /** null where the network has no faucet (mainnet). */
  friendbot_url: string | null;
};

export type SanitizedStarUsd = {
  code: string;
  classic_asset: string;
  sac: string;
};

export type SanitizedAssets = {
  native_xlm_sac: string;
  star_usd: SanitizedStarUsd;
};

export type SanitizedContracts = {
  collateral_registry: string;
  star_usd_controller: string;
  price_feed: string;
  active_pool: string;
  default_pool: string;
  coll_surplus_pool: string;
  stability_pool: string;
  trove_manager: string;
  sorted_troves: string;
  borrower_operations: string;
  trove_nft: string;
  branch_manager: string;
  branch_registration_coordinator: string;
};

export type SanitizedBootstrap = {
  trove_id: number;
  collateral_base_units: string;
  borrowed_base_units: string;
  annual_rate: string;
};

export type SanitizedFlags = {
  local_network: boolean;
  mock_oracle: boolean;
};

export type SanitizedDeployment = {
  schema_version: 1;
  network: SanitizedNetwork;
  assets: SanitizedAssets;
  contracts: SanitizedContracts;
  bootstrap: SanitizedBootstrap;
  risk_parameters: Record<string, string>;
  flags: SanitizedFlags;
  fingerprint: string;
  /** Public standard SubQuery GraphQL endpoint and expected indexer deployment. */
  indexer?: { url: string; fingerprint: string };
};
