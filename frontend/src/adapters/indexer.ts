import type { SanitizedDeployment } from "@/config/types.ts";

export type IndexerState = {
  fingerprint: string;
  discoveryComplete: boolean;
  indexedLedger: number;
  lastSuccessfulReadAt: string | null;
  historyMode: string;
};
export type IndexedVault = {
  troveId: number;
  owner: string | null;
  status: string;
  collateral: string;
  recordedDebt: string | null;
  annualInterestRate: string | null;
  observedLedger: number;
  observedAt: string;
};
const STATE = "fingerprint discoveryComplete indexedLedger lastSuccessfulReadAt historyMode";
const FIELDS = "troveId owner status collateral recordedDebt annualInterestRate observedLedger observedAt";
const PAGE_QUERY = `query Vaults($branch: String!, $after: Float!) {
  indexerState(id: "global") { ${STATE} }
  troveObservations(first: 50, orderBy: TROVE_ID_ASC, filter: {
    branchId: {equalTo: $branch}, troveId: {greaterThan: $after}
  }) { nodes { ${FIELDS} } }
}`;
const OWNER_PAGE_QUERY = `query Vaults($branch: String!, $after: Float!, $owner: StringFilter!) {
  indexerState(id: "global") { ${STATE} }
  troveObservations(first: 50, orderBy: TROVE_ID_ASC, filter: {
    branchId: {equalTo: $branch}, troveId: {greaterThan: $after}, owner: $owner
  }) { nodes { ${FIELDS} } }
}`;

export function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffff_ffff;
}

export function utcTimestamp(value: string): number {
  return Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : `${value}Z`);
}

/**
 * Observations must be recent to be trusted. The small negative bound absorbs
 * clock skew between the indexer host and the browser; the positive bound is
 * the staleness ceiling. Both the state check and per-node ordering candidates
 * use this, so the two can never drift apart.
 */
export function isFresh(observedAt: string): boolean {
  const age = Date.now() - utcTimestamp(observedAt);
  // 5 minutes: the hosted indexer refreshes its contract reads every few
  // ledgers but can trail the chain tip by about a minute.
  return Number.isFinite(age) && age >= -5_000 && age <= 300_000;
}

export function validateIndexerState(config: SanitizedDeployment, state: IndexerState | null): IndexerState {
  if (!config.indexer || state?.fingerprint !== config.indexer.fingerprint) {
    throw new Error("Indexer deployment mismatch");
  }
  if (!state.discoveryComplete || !Number.isSafeInteger(state.indexedLedger) || state.indexedLedger < 1 ||
      !state.lastSuccessfulReadAt || !isFresh(state.lastSuccessfulReadAt)) {
    throw new Error("Indexer is catching up or stale");
  }
  return state;
}

export async function indexerQuery<T>(config: SanitizedDeployment, query: string,
  variables: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  if (!config.indexer) throw new Error("Indexer is not configured");
  const response = await fetch(config.indexer.url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
    credentials: "omit", redirect: "error",
  });
  if (!response.ok) throw new Error(`Indexer request failed (${response.status})`);
  const body = await response.json() as { data?: T; errors?: unknown[] };
  if (body.errors?.length || !body.data) throw new Error("Indexer query failed");
  return body.data;
}

export async function fetchIndexedVaultPage(config: SanitizedDeployment, after = 0,
  owner?: string, signal?: AbortSignal) {
  const data = await indexerQuery<{
    indexerState: IndexerState | null; troveObservations: { nodes: IndexedVault[] };
  }>(config, owner ? OWNER_PAGE_QUERY : PAGE_QUERY, owner
    ? { branch: config.assets.native_xlm_sac, after, owner: { equalTo: owner } }
    : { branch: config.assets.native_xlm_sac, after }, signal);
  const state = validateIndexerState(config, data.indexerState);
  const nodes = data.troveObservations?.nodes;
  if (!Array.isArray(nodes) || nodes.length > 50) throw new Error("Invalid indexer page");
  let cursor = after;
  for (const node of nodes) {
    if (!validId(node.troveId) || node.troveId <= cursor || (owner && node.owner !== owner) ||
        !Number.isSafeInteger(node.observedLedger) || !Number.isFinite(utcTimestamp(node.observedAt)) ||
        !/^\d+$/.test(node.collateral) ||
        (node.recordedDebt !== null && !/^\d+$/.test(node.recordedDebt)) ||
        (node.annualInterestRate !== null && !/^\d+$/.test(node.annualInterestRate))) {
      throw new Error("Invalid indexer observation");
    }
    cursor = node.troveId;
  }
  return { state, nodes, next: nodes.length === 50 ? cursor : null };
}

export async function discoverWalletVaults(config: SanitizedDeployment, owner: string) {
  const ids: number[] = [];
  const signal = AbortSignal.timeout(20_000);
  let after = 0;
  // Explicit bound: never present a truncated account as complete.
  for (let page = 0; page < 100; page += 1) {
    const result = await fetchIndexedVaultPage(config, after, owner, signal);
    ids.push(...result.nodes.map((node) => node.troveId));
    if (result.next === null) return { ids, ledger: result.state.indexedLedger };
    after = result.next;
  }
  throw new Error("Wallet discovery exceeds the supported page limit");
}
