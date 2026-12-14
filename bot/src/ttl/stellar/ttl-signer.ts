import { type Keypair } from "@stellar/stellar-sdk";

import {
  UnixSocketSigner,
  type UnixSocketSignerOptions,
} from "../../shared/stellar/unix-socket-signer.js";
import type { TtlSigner, TtlSigningIntent } from "../ports/ttl-signer.js";

export class TtlSignerProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TtlSignerProtocolError";
  }
}

function assertIntent(intent: TtlSigningIntent, publicKey: string, digest: Buffer): void {
  if (
    intent.purpose !== "lucent-ttl-renewal" ||
    intent.sourceAccount !== publicKey ||
    intent.transactionHash !== digest.toString("hex")
  ) {
    throw new TtlSignerProtocolError("TTL signing intent does not match the requested digest");
  }
}

export class LocalTtlSigner implements TtlSigner {
  readonly publicKey: string;

  constructor(private readonly keypair: Keypair) {
    this.publicKey = keypair.publicKey();
  }

  async assertReady(): Promise<void> {}

  async signDigest(digest: Buffer, intent: TtlSigningIntent): Promise<Buffer> {
    if (digest.length !== 32) throw new Error("TTL signing requires an exact 32-byte digest");
    assertIntent(intent, this.publicKey, digest);
    return this.keypair.sign(digest);
  }
}

export type { UnixSocketSignerTransport as TtlUnixSocketTransport } from "../../shared/stellar/unix-socket-signer.js";

export class TtlUnixSocketSigner extends UnixSocketSigner<TtlSigningIntent> implements TtlSigner {
  constructor(options: UnixSocketSignerOptions) {
    super(options, {
      maximumRequestBytes: 512 * 1_024,
      assertIntent,
      error: (message) => new TtlSignerProtocolError(message),
    });
  }
}
