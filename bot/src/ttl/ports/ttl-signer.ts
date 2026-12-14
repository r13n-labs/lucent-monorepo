export type TtlSigningIntent = {
  kind: "transaction";
  purpose: "lucent-ttl-renewal";
  sourceAccount: string;
  networkPassphrase: string;
  unsignedEnvelopeXdr: string;
  transactionHash: string;
  sourceSequence: string;
  feeStroops: string;
  minTime: string;
  maxTime: string;
  extendTo: number;
  readOnlyLedgerKeys: string[];
};

export interface TtlSigner {
  readonly publicKey: string;
  assertReady(): Promise<void>;
  signDigest(digest: Buffer, intent: TtlSigningIntent): Promise<Buffer>;
}
