export const BOOTSTRAP_COMMAND = "e2e/scripts/bootstrap-local.sh";

export const TESTNET_SYNC_COMMAND = "npm run config:testnet";

// Public Stellar testnet endpoints. The deployment manifest records only
// `"network": "testnet"`, so the URLs live here rather than in the manifest.
export const TESTNET_NETWORK = {
  name: "testnet",
  passphrase: "Test SDF Network ; September 2015",
  rpc_url: "https://soroban-testnet.stellar.org",
  horizon_url: "https://horizon-testnet.stellar.org",
  friendbot_url: "https://friendbot.stellar.org",
} as const;

export const MAINNET_SYNC_COMMAND = "npm run config:mainnet";

// Public Stellar mainnet endpoints. The manifest records `"network": "public"`.
// Mainnet has no faucet.
export const MAINNET_NETWORK = {
  name: "mainnet",
  passphrase: "Public Global Stellar Network ; September 2015",
  rpc_url: "https://soroban-rpc.mainnet.stellar.gateway.fm",
  horizon_url: "https://horizon.stellar.org",
  friendbot_url: null,
} as const;
