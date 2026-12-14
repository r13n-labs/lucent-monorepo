import type { SanitizedDeployment } from "@/config/types.ts";

/** How an unfunded wallet can get XLM on the active network. */
export type FundingGuidance =
  // Local E2E network: the app funds the account through Friendbot.
  | { kind: "friendbot_button" }
  // A public faucet the user opens themselves (testnet).
  | { kind: "faucet_link"; url: string }
  // No faucet (mainnet): send XLM from another wallet or an exchange.
  | { kind: "send_xlm" };

export function fundingGuidance(config: SanitizedDeployment, address: string): FundingGuidance {
  const faucet = config.network.friendbot_url;
  if (!faucet) return { kind: "send_xlm" };
  if (config.flags.local_network) return { kind: "friendbot_button" };
  const url = new URL(faucet);
  url.searchParams.set("addr", address);
  return { kind: "faucet_link", url: url.toString() };
}
