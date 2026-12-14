export type NetworkConfig = {
  rpcUrl: string;
  horizonUrl: string;
  passphrase: string;
  friendbotUrl: string;
};

/** Standalone / Quickstart local network defaults. */
export const LOCAL_NETWORK: NetworkConfig = {
  rpcUrl: process.env.E2E_RPC_URL ?? "http://localhost:8000/soroban/rpc",
  horizonUrl: process.env.E2E_HORIZON_URL ?? "http://localhost:8000",
  passphrase:
    process.env.E2E_NETWORK_PASSPHRASE ?? "Standalone Network ; February 2017",
  friendbotUrl:
    process.env.E2E_FRIENDBOT_URL ?? "http://localhost:8000/friendbot",
};

export function loadNetwork(): NetworkConfig {
  return {
    rpcUrl: process.env.E2E_RPC_URL ?? LOCAL_NETWORK.rpcUrl,
    horizonUrl: process.env.E2E_HORIZON_URL ?? LOCAL_NETWORK.horizonUrl,
    passphrase:
      process.env.E2E_NETWORK_PASSPHRASE ?? LOCAL_NETWORK.passphrase,
    friendbotUrl:
      process.env.E2E_FRIENDBOT_URL ?? LOCAL_NETWORK.friendbotUrl,
  };
}
