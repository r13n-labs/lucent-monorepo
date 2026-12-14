export type LocalSigner = {
  kind: "agent";
  publicKey: string;
  signTransaction: (
    xdr: string,
    opts?: { networkPassphrase?: string; address?: string },
  ) => Promise<{ signedTxXdr: string; signerAddress?: string }>;
  signAuthEntry: (
    authEntry: string,
    opts?: { networkPassphrase?: string; address?: string },
  ) => Promise<{ signedAuthEntry: string; signerAddress?: string }>;
};

let current: LocalSigner | null = null;

export function setLocalSigner(signer: LocalSigner | null): void {
  current = signer;
}

export function getLocalSigner(): LocalSigner | null {
  return current;
}
