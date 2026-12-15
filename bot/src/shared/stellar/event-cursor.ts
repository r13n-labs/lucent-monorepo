/**
 * The ledger a Stellar RPC event cursor (`<toid>-<event index>`) points at. Unknown formats return
 * undefined so callers stay retryable rather than guessing.
 * https://github.com/stellar/go-stellar-sdk/blob/main/protocols/rpc/cursor.go
 */
export function eventCursorLedger(cursor: string): bigint | undefined {
  const parts = /^(\d{1,19})-(\d{1,10})$/.exec(cursor);
  if (!parts) return undefined;
  const toid = BigInt(parts[1]!);
  const eventIndex = BigInt(parts[2]!);
  if (toid > 0x7fff_ffff_ffff_ffffn || eventIndex > 0xffff_ffffn) return undefined;
  return toid >> 32n;
}
