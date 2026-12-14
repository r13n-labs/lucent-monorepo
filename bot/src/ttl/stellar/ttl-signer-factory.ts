import { Keypair } from "@stellar/stellar-sdk";

import { warnMainnetLocalSecret } from "../../shared/config/mainnet-relaxed-rules.js";
import type { TtlRuntimeConfig } from "../config/types.js";
import type { TtlSigner } from "../ports/ttl-signer.js";
import { LocalTtlSigner, TtlUnixSocketSigner } from "./ttl-signer.js";

export function createTtlSigner(config: TtlRuntimeConfig): TtlSigner | null {
  if (!config.executionEnabled || !config.submitEnabled) return null;
  if (config.signerBackend === "local-secret") {
    if (!config.keeperSecret) throw new Error("local TTL signer secret is unavailable");
    const keypair = Keypair.fromSecret(config.keeperSecret);
    if (config.environment === "mainnet") warnMainnetLocalSecret("ttl", keypair.publicKey());
    return new LocalTtlSigner(keypair);
  }
  if (!config.signerPublicKey || !config.signerSocketPath) {
    throw new Error("external TTL signer configuration is incomplete");
  }
  return new TtlUnixSocketSigner({
    publicKey: config.signerPublicKey,
    socketPath: config.signerSocketPath,
    timeoutMs: config.signerTimeoutMs,
  });
}
