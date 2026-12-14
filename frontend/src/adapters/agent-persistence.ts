import type { SanitizedDeployment } from "@/config/types.ts";

import { setLocalSigner } from "./active-signer.ts";
import { isAgentModeAllowed } from "./agent-mode-gate.ts";

const STORAGE_PREFIX = "lucent.agentSigner.";

/** Network name currently backing a persisted agent session, if any. */
let persistedNetwork: string | null = null;

export function agentStorageKey(network: string): string {
  return `${STORAGE_PREFIX}${network}`;
}

export function readAgentSecret(network: string): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(agentStorageKey(network));
    if (!raw) {
      return null;
    }
    // Accept raw Stellar secret seeds and `{ secret }` objects.
    if (raw.startsWith("S") && raw.length >= 56) {
      return raw;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      "secret" in parsed &&
      typeof (parsed as { secret: unknown }).secret === "string"
    ) {
      return (parsed as { secret: string }).secret;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeAgentSecret(network: string, secret: string): void {
  if (typeof window === "undefined") {
    return;
  }
  window.localStorage.setItem(
    agentStorageKey(network),
    JSON.stringify({ secret, network }),
  );
}

export function clearAgentSecret(network: string): void {
  if (typeof window === "undefined") {
    return;
  }
  window.localStorage.removeItem(agentStorageKey(network));
}

export function clearAllAgentSecrets(): void {
  if (typeof window === "undefined") {
    return;
  }
  const toRemove: string[] = [];
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const key = window.localStorage.key(i);
    if (key?.startsWith(STORAGE_PREFIX)) {
      toRemove.push(key);
    }
  }
  for (const key of toRemove) {
    window.localStorage.removeItem(key);
  }
}

export function markPersistedNetwork(network: string | null): void {
  persistedNetwork = network;
}

export function currentPersistedNetwork(): string | null {
  return persistedNetwork;
}

/**
 * Restore a previously persisted local agent session from localStorage.
 * Returns the public key when restored, otherwise null.
 */
export async function restoreAgentMode(
  config: SanitizedDeployment,
): Promise<string | null> {
  if (!isAgentModeAllowed(config)) {
    return null;
  }
  const secret = readAgentSecret(config.network.name);
  if (!secret) {
    return null;
  }
  try {
    const { agentSignerFromSecret } = await import("./agent-signer.ts");
    const signer = agentSignerFromSecret(secret, config.network.passphrase);
    setLocalSigner(signer);
    persistedNetwork = config.network.name;
    return signer.publicKey;
  } catch {
    clearAgentSecret(config.network.name);
    return null;
  }
}

export function clearAgentSession(networkName?: string): void {
  setLocalSigner(null);
  const network = networkName ?? persistedNetwork;
  if (network) {
    clearAgentSecret(network);
  } else {
    clearAllAgentSecrets();
  }
  persistedNetwork = null;
}
