export type Ed25519SigningPurpose =
  | "lucent-redemption"
  | "lucent-atomic-redemption"
  | "aquarius-buy-star-usd"
  | "aquarius-sell-collateral";

export type Ed25519SigningIntent =
  | {
      kind: "transaction";
      purpose: Ed25519SigningPurpose;
      sourceAccount: string;
      networkPassphrase: string;
      unsignedEnvelopeXdr: string;
      transactionHash: string;
      sourceSequence: string;
      feeStroops: string;
      minTime: string;
      maxTime: string;
    }
  | {
      kind: "soroban-authorization";
      purpose: "lucent-redemption";
      sourceAccount: string;
      networkPassphrase: string;
      authorizationPreimageXdr: string;
      authorizationHash: string;
      signatureExpirationLedger: number;
    };

export interface Ed25519Signer {
  readonly publicKey: string;
  assertReady(): Promise<void>;
  signDigest(digest: Buffer, intent: Ed25519SigningIntent): Promise<Buffer>;
}
