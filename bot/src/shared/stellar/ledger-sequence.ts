import type { rpc } from "@stellar/stellar-sdk";

/**
 * The RPC's latest ledger sequence, read from `getHealth`.
 *
 * Read-only loops that need only the sequence use this instead of `getLatestLedger`: since SDK 16
 * that call returns and decodes the whole ledger (about 1.9 MB on mainnet), while `getHealth`
 * answers with the sequence in a few hundred bytes. It also requires the RPC to call itself
 * healthy, so an RPC that has fallen behind cannot anchor a ledger-bounded read. Callers that need
 * the ledger's close time (transaction time bounds) must keep using `getLatestLedger`.
 */
export async function latestLedgerSequence(server: Pick<rpc.Server, "getHealth">): Promise<number> {
  const health = await server.getHealth();
  if (health.status !== "healthy") throw new Error("RPC getHealth did not report status healthy");
  if (!Number.isSafeInteger(health.latestLedger) || health.latestLedger <= 0) {
    throw new Error("RPC getHealth did not report a positive latest ledger");
  }
  return health.latestLedger;
}
