import { Keypair } from "@stellar/stellar-sdk";
import { basicNodeSigner } from "@stellar/stellar-sdk/contract";

import type { LocalSigner } from "./active-signer.ts";

function signerFromKeypair(keypair: Keypair, networkPassphrase: string): LocalSigner {
  const node = basicNodeSigner(keypair, networkPassphrase);
  return {
    kind: "agent",
    publicKey: keypair.publicKey(),
    signTransaction: (xdr, opts) => node.signTransaction(xdr, opts),
    signAuthEntry: (authEntry, opts) => node.signAuthEntry(authEntry, opts),
  };
}

export function createAgentSigner(networkPassphrase: string): LocalSigner {
  return signerFromKeypair(Keypair.random(), networkPassphrase);
}

/** Rebuild a local agent signer from a secret seed (localStorage restore). */
export function agentSignerFromSecret(
  secret: string,
  networkPassphrase: string,
): LocalSigner {
  return signerFromKeypair(Keypair.fromSecret(secret), networkPassphrase);
}

/** Create a new agent signer and return the secret for local persistence. */
export function createPersistedAgentSigner(networkPassphrase: string): {
  signer: LocalSigner;
  secret: string;
} {
  const keypair = Keypair.random();
  return {
    signer: signerFromKeypair(keypair, networkPassphrase),
    secret: keypair.secret(),
  };
}
