import type { SanitizedDeployment } from "@/config/types.ts";

import { getLocalSigner, setLocalSigner } from "./active-signer.ts";
import {
  clearAgentSession,
  markPersistedNetwork,
  readAgentSecret,
  restoreAgentMode,
  writeAgentSecret,
} from "./agent-persistence.ts";
import { isAgentModeAllowed } from "./agent-mode-gate.ts";
import { fundWithFriendbot } from "./horizon.ts";
import { detectStarUsdTrustline, enableStarUsd, loadHorizonAccount } from "./trustline.ts";

export { isAgentModeAllowed, restoreAgentMode };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function waitForHorizonAccount(
  config: SanitizedDeployment,
  address: string,
  attempts = 20,
): Promise<boolean> {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await loadHorizonAccount(config, address);
      return true;
    } catch {
      await sleep(400);
    }
  }
  return false;
}

export async function bootstrapAgentAccount(
  config: SanitizedDeployment,
  address: string,
): Promise<{ funded: boolean; trustlineEnabled: boolean }> {
  await fundWithFriendbot(config, address);
  const funded = await waitForHorizonAccount(config, address);
  if (!funded) {
    return { funded: false, trustlineEnabled: false };
  }
  const trust = await detectStarUsdTrustline(config, address);
  if (trust.enabled) {
    return { funded: true, trustlineEnabled: true };
  }
  await enableStarUsd(config, address);
  const after = await detectStarUsdTrustline(config, address);
  return { funded: true, trustlineEnabled: after.enabled };
}

export async function startAgentMode(config: SanitizedDeployment): Promise<string> {
  if (!import.meta.env.DEV) {
    throw new Error("Agent mode is excluded from production builds.");
  }
  if (!config.flags.local_network) {
    throw new Error("Agent mode is only available on the local E2E network.");
  }
  const { agentSignerFromSecret, createPersistedAgentSigner } = await import(
    "./agent-signer.ts"
  );
  const network = config.network.name;
  const existing = readAgentSecret(network);
  const signer = existing
    ? agentSignerFromSecret(existing, config.network.passphrase)
    : (() => {
        const created = createPersistedAgentSigner(config.network.passphrase);
        writeAgentSecret(network, created.secret);
        return created.signer;
      })();
  setLocalSigner(signer);
  markPersistedNetwork(network);
  try {
    await bootstrapAgentAccount(config, signer.publicKey);
  } catch {
    // Keep the session connected so the user can fund/enable from the banners.
  }
  return signer.publicKey;
}

export function stopAgentMode(networkName?: string): void {
  clearAgentSession(networkName);
}

export function agentModePublicKey(): string | null {
  return getLocalSigner()?.publicKey ?? null;
}
