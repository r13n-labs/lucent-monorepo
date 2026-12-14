/** Standard SubQuery GraphQL only; no custom resolver or server process. */
// BigInt entity columns are exposed as BigFloat by the pinned query service.
// Supply integer decimal strings; never convert amounts/rates to JS numbers.
export const ORDERING_QUERY = `query Ordering($stateId: String!, $branch: String!, $rate: BigFloat!, $insertId: Float!, $exclude: [Float!]!) {
  indexerState(id: $stateId) { discoveryComplete indexedLedger lastSuccessfulReadAt }
  previous: sortedTroveNodes(first: 1, orderBy: [ANNUAL_INTEREST_RATE_DESC, TROVE_ID_DESC],
    filter: {branchId: {equalTo: $branch}, troveId: {notIn: $exclude}, or: [
      {annualInterestRate: {lessThan: $rate}},
      {annualInterestRate: {equalTo: $rate}, troveId: {lessThan: $insertId}}
    ]}) { nodes { troveId observedLedger observedAt } }
  next: sortedTroveNodes(first: 1, orderBy: [ANNUAL_INTEREST_RATE_ASC, TROVE_ID_ASC],
    filter: {branchId: {equalTo: $branch}, troveId: {notIn: $exclude}, or: [
      {annualInterestRate: {greaterThan: $rate}},
      {annualInterestRate: {equalTo: $rate}, troveId: {greaterThanOrEqualTo: $insertId}}
    ]}) { nodes { troveId observedLedger observedAt } }
}`;

export const OWNER_TROVES_QUERY = `query OwnerTroves($stateId: String!, $branch: String!, $owner: String!, $afterId: Float!, $limit: Int!) {
  indexerState(id: $stateId) { discoveryComplete indexedLedger lastSuccessfulReadAt }
  troveObservations(first: $limit, orderBy: TROVE_ID_ASC,
    filter: {branchId: {equalTo: $branch}, owner: {equalTo: $owner}, troveId: {greaterThan: $afterId}}) {
    nodes { troveId status collateral recordedDebt annualInterestRate batchManager observedLedger observedAt }
  }
}`;

type Candidate = { troveId: number; observedLedger: number; observedAt: string };
type OrderingResult = {
  indexerState?: { discoveryComplete: boolean; indexedLedger: number; lastSuccessfulReadAt?: string } | null;
  previous: { nodes: Candidate[] }; next: { nodes: Candidate[] };
};
/** Reject stale candidates instead of filtering them out and returning false
 * adjacency. These hints remain advisory: storage pages are not one snapshot,
 * and transaction callers must validate neighbors against the contract. */
export function readOrderingCandidates(result: OrderingResult, latestLedger: number,
  now = Date.now(), maxLag = 12, maxAgeMs = 60_000): { previous_id?: number; next_id?: number } {
  const state = result.indexerState;
  // SubQuery's Date scalar may serialize PostgreSQL UTC timestamps without a
  // timezone suffix. Do not interpret those in the wallet's local timezone.
  const timestamp = (value: string) => Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : `${value}Z`);
  const fresh = (value?: string) => !!value && Number.isFinite(timestamp(value)) &&
    now - timestamp(value) >= 0 && now - timestamp(value) <= maxAgeMs;
  if (!state?.discoveryComplete || !fresh(state.lastSuccessfulReadAt) ||
    latestLedger - state.indexedLedger > maxLag || state.indexedLedger > latestLedger) throw new Error("Indexer incomplete or stale");
  for (const node of [...result.previous.nodes, ...result.next.nodes]) {
    if (!Number.isInteger(node.troveId) || node.troveId < 1 || node.troveId > 0xffff_ffff ||
      !fresh(node.observedAt) || latestLedger - node.observedLedger > maxLag || node.observedLedger > latestLedger) {
      throw new Error("Ordering candidate invalid or stale");
    }
  }
  return { previous_id: result.previous.nodes[0]?.troveId, next_id: result.next.nodes[0]?.troveId };
}
