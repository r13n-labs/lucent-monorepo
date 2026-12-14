import { LOCAL_NETWORK_ENABLED } from "./load-config.ts";
import type { SanitizedDeployment } from "./types.ts";

export type NetworkId = "local" | "testnet" | "mainnet";

// `protocolAvailable` is false where no Lucent branch is deployed.
export type NetworkProfile = {
  id: NetworkId;
  label: string;
  passphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  /** null where the network has no faucet. */
  friendbotUrl: string | null;
  protocolAvailable: boolean;
};

export const DEFAULT_NETWORK: NetworkId = "mainnet";

// Local only exists in dev builds; production ships mainnet (the default) and testnet.
export const AVAILABLE_NETWORKS: readonly NetworkId[] = LOCAL_NETWORK_ENABLED
  ? ["mainnet", "testnet", "local"]
  : ["mainnet", "testnet"];

export function isNetworkAvailable(id: NetworkId): boolean {
  return AVAILABLE_NETWORKS.includes(id);
}

export const LOCAL_UNCONFIGURED: NetworkProfile = {
  id: "local",
  label: "Local",
  passphrase: "",
  rpcUrl: "",
  horizonUrl: "",
  friendbotUrl: null,
  protocolAvailable: false,
};

function profileFrom(
  id: NetworkId,
  label: string,
  config: SanitizedDeployment,
): NetworkProfile {
  return {
    id,
    label,
    passphrase: config.network.passphrase,
    rpcUrl: config.network.rpc_url,
    horizonUrl: config.network.horizon_url,
    friendbotUrl: config.network.friendbot_url,
    protocolAvailable: true,
  };
}

export function localProfileFrom(config: SanitizedDeployment): NetworkProfile {
  return profileFrom("local", "Local", config);
}

export function testnetProfileFrom(config: SanitizedDeployment): NetworkProfile {
  return profileFrom("testnet", "Testnet", config);
}

export function mainnetProfileFrom(config: SanitizedDeployment): NetworkProfile {
  return profileFrom("mainnet", "Mainnet", config);
}

export function isNetworkId(value: unknown): value is NetworkId {
  return value === "local" || value === "testnet" || value === "mainnet";
}

const STORAGE_KEY = "lucent.network";

export function readStoredNetwork(): NetworkId | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    // A production build must ignore a "local" left in storage by a dev build.
    return isNetworkId(raw) && isNetworkAvailable(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function storeNetwork(id: NetworkId): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Ignore storage failures; selection just will not persist.
  }
}
