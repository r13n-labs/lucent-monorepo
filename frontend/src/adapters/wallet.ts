import { Networks, StellarWalletsKit } from "@creit.tech/stellar-wallets-kit";
import { defaultModules } from "@creit.tech/stellar-wallets-kit/modules/utils";

import { getLocalSigner } from "./active-signer.ts";

let initialized = false;

function networkFromPassphrase(passphrase: string): Networks {
  if (passphrase === Networks.STANDALONE) {
    return Networks.STANDALONE;
  }
  if (passphrase === Networks.TESTNET) {
    return Networks.TESTNET;
  }
  if (passphrase === Networks.PUBLIC) {
    return Networks.PUBLIC;
  }
  return Networks.STANDALONE;
}

// `init` is not re-runnable, so a later network switch goes through `setNetwork`.
export function initWalletKit(passphrase: string): void {
  if (typeof window === "undefined") {
    return;
  }
  const network = networkFromPassphrase(passphrase);
  if (!initialized) {
    StellarWalletsKit.init({ modules: defaultModules(), network });
    initialized = true;
    return;
  }
  StellarWalletsKit.setNetwork(network);
}

export async function connectWallet(): Promise<string> {
  const { address } = await StellarWalletsKit.authModal();
  const { stopAgentMode } = await import("./agent-mode.ts");
  // Drop any persisted local agent session after a wallet is chosen.
  stopAgentMode();
  return address;
}

export async function disconnectWallet(): Promise<void> {
  const { stopAgentMode } = await import("./agent-mode.ts");
  stopAgentMode();
  try {
    await StellarWalletsKit.disconnect();
  } catch {
    // Kit may not have a session if agent mode was used.
  }
}

export async function walletAddress(): Promise<string | null> {
  const local = getLocalSigner();
  if (local) {
    return local.publicKey;
  }
  try {
    const { address } = await StellarWalletsKit.getAddress();
    return address || null;
  } catch {
    return null;
  }
}

export async function walletNetworkPassphrase(): Promise<string | null> {
  if (getLocalSigner()) {
    return null;
  }
  try {
    const network = await StellarWalletsKit.getNetwork();
    return network.networkPassphrase;
  } catch {
    return null;
  }
}

// The kit's cached address can outlive the wallet's actual access grant, which
// otherwise shows a signing prompt with Confirm silently disabled. fetchAddress()
// re-requests access (a no-op if already granted); failures fall through so
// signing itself reports the real error.
async function ensureWalletAccess(): Promise<void> {
  try {
    await StellarWalletsKit.fetchAddress();
  } catch {
    // no-op
  }
}

export async function signTransactionXdr(
  xdr: string,
  opts: { networkPassphrase: string; address: string },
): Promise<{ signedTxXdr: string; signerAddress?: string }> {
  const local = getLocalSigner();
  if (local) {
    return local.signTransaction(xdr, opts);
  }
  await ensureWalletAccess();
  return StellarWalletsKit.signTransaction(xdr, opts);
}

export async function signAuthEntry(
  authEntry: string,
  opts: { networkPassphrase: string; address: string },
): Promise<{ signedAuthEntry: string; signerAddress?: string }> {
  const local = getLocalSigner();
  if (local) {
    return local.signAuthEntry(authEntry, opts);
  }
  await ensureWalletAccess();
  return StellarWalletsKit.signAuthEntry(authEntry, opts);
}

export async function openProfile(): Promise<void> {
  await StellarWalletsKit.profileModal();
}
