/**
 * Owner-approved relaxations of the original mainnet release gate. They are deliberate,
 * flag-gated and documented in bot/docs/mainnet-relaxed-rules.md. The message names the
 * public signer only; it must never carry secret material.
 */
export function mainnetLocalSecretWarning(keeper: string, signerPublicKey: string | null): string {
  return (
    `MAINNET RELAXED SIGNER RULE IN EFFECT: the ${keeper} keeper signs with a local secret key ` +
    `(signer ${signerPublicKey ?? "unknown"}) instead of the external signer required by the original ` +
    "release gate; single-RPC provider policy applies; see bot/docs/mainnet-relaxed-rules.md"
  );
}

/** One structured warning line on stderr for entrypoints that have no logger yet. */
export function warnMainnetLocalSecret(keeper: string, signerPublicKey: string | null): void {
  process.stderr.write(
    `${JSON.stringify({ level: "warn", keeper, msg: mainnetLocalSecretWarning(keeper, signerPublicKey) })}\n`,
  );
}
