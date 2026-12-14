/**
 * Close time, in Unix seconds, of the ledger an RPC reported as its latest.
 *
 * Transaction time bounds and the atomic executor deadline are built from this value, so a missing
 * or non-numeric field must fail the build instead of coercing to zero (`BigInt("")` is `0n`).
 */
export function ledgerCloseTime(ledger: { readonly closeTime: string }): bigint {
  if (!/^[1-9]\d*$/.test(ledger.closeTime)) {
    throw new Error("RPC latest ledger close time is not a positive integer");
  }
  return BigInt(ledger.closeTime);
}
