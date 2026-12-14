import { createHash } from "node:crypto";

import { Keypair, StrKey, type Transaction, authorizeEntry, type xdr } from "@stellar/stellar-sdk";

import {
  UnixSocketSigner,
  type UnixSocketSignerOptions,
} from "../../shared/stellar/unix-socket-signer.js";
import type {
  Ed25519Signer,
  Ed25519SigningIntent,
  Ed25519SigningPurpose,
} from "../ports/ed25519-signer.js";

export class SignerProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignerProtocolError";
  }
}

function assertIntent(intent: Ed25519SigningIntent, publicKey: string, digest: Buffer): void {
  if (intent.sourceAccount !== publicKey) {
    throw new SignerProtocolError("signing intent source does not match the configured signer");
  }
  const expectedHash =
    intent.kind === "transaction" ? intent.transactionHash : intent.authorizationHash;
  if (expectedHash !== digest.toString("hex")) {
    throw new SignerProtocolError("signing intent hash does not match the requested digest");
  }
}

export async function signDigestVerified(
  signer: Ed25519Signer,
  digest: Buffer,
  intent: Ed25519SigningIntent,
): Promise<Buffer> {
  if (!StrKey.isValidEd25519PublicKey(signer.publicKey)) {
    throw new SignerProtocolError("signer public key is not a valid Stellar account");
  }
  if (digest.length !== 32) {
    throw new SignerProtocolError("Ed25519 signing requires an exact 32-byte digest");
  }
  assertIntent(intent, signer.publicKey, digest);
  const signature = Buffer.from(await signer.signDigest(Buffer.from(digest), intent));
  if (
    signature.length !== 64 ||
    !Keypair.fromPublicKey(signer.publicKey).verify(digest, signature)
  ) {
    throw new SignerProtocolError("signer returned a signature that does not verify");
  }
  return signature;
}

export function transactionSigningIntent(
  transaction: Transaction,
  purpose: Ed25519SigningPurpose,
  expected: {
    sourceAccount: string;
    sourceSequence: string;
    feeStroops: string;
    minTime: string;
    maxTime: string;
  },
): Extract<Ed25519SigningIntent, { kind: "transaction" }> {
  if (transaction.signatures.length !== 0) {
    throw new SignerProtocolError("transaction already contains envelope signatures");
  }
  const timeBounds = transaction.timeBounds;
  if (!timeBounds) {
    throw new SignerProtocolError("transaction has no time bounds");
  }
  if (
    transaction.source !== expected.sourceAccount ||
    transaction.sequence !== expected.sourceSequence ||
    transaction.fee !== expected.feeStroops ||
    timeBounds.minTime !== expected.minTime ||
    timeBounds.maxTime !== expected.maxTime
  ) {
    throw new SignerProtocolError("assembled transaction does not match prepared signing metadata");
  }
  return {
    kind: "transaction",
    purpose,
    sourceAccount: transaction.source,
    networkPassphrase: transaction.networkPassphrase,
    unsignedEnvelopeXdr: transaction.toXDR(),
    transactionHash: transaction.hash().toString("hex"),
    sourceSequence: transaction.sequence,
    feeStroops: transaction.fee,
    minTime: timeBounds.minTime,
    maxTime: timeBounds.maxTime,
  };
}

export async function authorizeSorobanEntryVerified(
  signer: Ed25519Signer,
  entry: xdr.SorobanAuthorizationEntry,
  signatureExpirationLedger: number,
  networkPassphrase: string,
): Promise<xdr.SorobanAuthorizationEntry> {
  return authorizeEntry(
    entry,
    async (preimage) => {
      const preimageXdr = preimage.toXDR();
      const digest = createHash("sha256").update(preimageXdr).digest();
      const signature = await signDigestVerified(signer, digest, {
        kind: "soroban-authorization",
        purpose: "lucent-redemption",
        sourceAccount: signer.publicKey,
        networkPassphrase,
        authorizationPreimageXdr: preimage.toXDR("base64"),
        authorizationHash: digest.toString("hex"),
        signatureExpirationLedger,
      });
      return { signature, publicKey: signer.publicKey };
    },
    signatureExpirationLedger,
    networkPassphrase,
  );
}

export class LocalKeypairEd25519Signer implements Ed25519Signer {
  readonly publicKey: string;

  constructor(private readonly keypair: Keypair) {
    this.publicKey = keypair.publicKey();
  }

  async assertReady(): Promise<void> {}

  async signDigest(digest: Buffer, intent: Ed25519SigningIntent): Promise<Buffer> {
    assertIntent(intent, this.publicKey, digest);
    return this.keypair.sign(digest);
  }
}

export type {
  UnixSocketSignerOptions as UnixSocketEd25519SignerOptions,
  UnixSocketSignerTransport,
} from "../../shared/stellar/unix-socket-signer.js";

export class UnixSocketEd25519Signer
  extends UnixSocketSigner<Ed25519SigningIntent>
  implements Ed25519Signer
{
  constructor(options: UnixSocketSignerOptions) {
    super(options, {
      maximumRequestBytes: 256 * 1_024,
      assertIntent,
      error: (message) => new SignerProtocolError(message),
    });
  }
}
