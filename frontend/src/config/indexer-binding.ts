/**
 * Build-time check that a committed indexer binding is live: the endpoint must
 * answer with the fingerprint the config pins. The fingerprint covers the
 * indexer's start ledger, so a re-indexed deployment gets a new one and every
 * browser would otherwise report "Indexer deployment mismatch".
 *
 * Returns null when the binding is live, otherwise the reason it is not.
 */
export async function checkIndexerBinding(
  indexer: { url: string; fingerprint: string },
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  let response: Response;
  try {
    response = await fetchImpl(indexer.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: '{ indexerState(id: "global") { fingerprint } }' }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    return `Indexer ${indexer.url} is unreachable (${error instanceof Error ? error.message : String(error)})`;
  }
  if (!response.ok) return `Indexer ${indexer.url} answered HTTP ${response.status}`;
  let served: unknown;
  try {
    const body = (await response.json()) as { data?: { indexerState?: { fingerprint?: unknown } | null } };
    served = body.data?.indexerState?.fingerprint;
  } catch {
    return `Indexer ${indexer.url} did not answer with GraphQL JSON`;
  }
  if (served !== indexer.fingerprint) {
    return `Indexer ${indexer.url} serves fingerprint ${String(served)}, but the config pins ${indexer.fingerprint}`;
  }
  return null;
}
