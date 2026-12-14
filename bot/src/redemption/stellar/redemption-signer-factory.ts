import { Keypair } from "@stellar/stellar-sdk";

import { warnMainnetLocalSecret } from "../../shared/config/mainnet-relaxed-rules.js";
import type { RedemptionRuntimeConfig } from "../config/schema.js";
import type { Ed25519Signer } from "../ports/ed25519-signer.js";
import { LocalKeypairEd25519Signer, UnixSocketEd25519Signer } from "./ed25519-signer.js";

export function createRedemptionSigner(config: RedemptionRuntimeConfig): Ed25519Signer | null {
  if (!config.executionEnabled) return null;
  if (config.signerBackend === "local-secret") {
    if (!config.redeemerSecret) {
      throw new Error("local redemption signer secret is unavailable");
    }
    const keypair = Keypair.fromSecret(config.redeemerSecret);
    if (config.environment === "mainnet") warnMainnetLocalSecret("redemption", keypair.publicKey());
    return new LocalKeypairEd25519Signer(keypair);
  }
  if (!config.signerPublicKey || !config.signerSocketPath) {
    throw new Error("external redemption signer configuration is incomplete");
  }
  return new UnixSocketEd25519Signer({
    publicKey: config.signerPublicKey,
    socketPath: config.signerSocketPath,
    timeoutMs: config.signerTimeoutMs,
  });
}
