import {
  MAINNET_COLLATERAL_REGISTRY_VERSION,
  contractProfile,
} from "../../shared/stellar/supported-contracts.js";

export function redemptionCompatibility(sourceCommit: string | null) {
  const profile = contractProfile(sourceCommit);
  return {
    registryVersion: profile.abi === "mainnet-v1" ? MAINNET_COLLATERAL_REGISTRY_VERSION : 11,
    contracts: profile.contracts,
  };
}
