import type { SanitizedDeployment } from "@/config/types.ts";
import { indexerQuery, isFresh, validateIndexerState, validId, type IndexerState } from "./indexer.ts";
import { type OrderingHintOptions, type OrderingHint, parseOptionalU32, unwrapHostValue } from "./ordering-hint.ts";
import { viewMethod } from "./clients.ts";
import { effectiveTroveRate } from "./trove-rate.ts";

const QUERY = `query Ordering($branch: String!, $rate: BigFloat!, $id: Float!, $exclude: [Float!]!) {
  indexerState(id: "global") { fingerprint discoveryComplete indexedLedger lastSuccessfulReadAt historyMode }
  previous: sortedTroveNodes(first: 1, orderBy: [ANNUAL_INTEREST_RATE_DESC, TROVE_ID_DESC], filter: {
    branchId: {equalTo: $branch}, troveId: {notIn: $exclude}, or: [
      {annualInterestRate: {lessThan: $rate}}, {annualInterestRate: {equalTo: $rate}, troveId: {lessThan: $id}}
    ]}) { nodes { troveId observedAt } }
  next: sortedTroveNodes(first: 1, orderBy: [ANNUAL_INTEREST_RATE_ASC, TROVE_ID_ASC], filter: {
    branchId: {equalTo: $branch}, troveId: {notIn: $exclude}, or: [
      {annualInterestRate: {greaterThan: $rate}}, {annualInterestRate: {equalTo: $rate}, troveId: {greaterThanOrEqualTo: $id}}
    ]}) { nodes { troveId observedAt } }
}`;

/** Match SortedTroves adjacency after removing excludeId. Simulation still checks
 * the final atomic state; a concurrent transaction can invalidate any hint. */
export async function fetchIndexedOrderingHint(config: SanitizedDeployment, rate: bigint,
  options: OrderingHintOptions): Promise<OrderingHint> {
  const id = options.insertId ?? 0xffff_ffff;
  if (!validId(id) || (options.excludeId !== undefined && !validId(options.excludeId))) throw new Error("Invalid ordering ID");
  type Node = { troveId: number; observedAt: string };
  const data = await indexerQuery<{ indexerState: IndexerState | null;
    previous: { nodes: Node[] }; next: { nodes: Node[] } }>(config, QUERY, {
      branch: config.assets.native_xlm_sac, rate: rate.toString(), id,
      exclude: options.excludeId === undefined ? [] : [options.excludeId],
    });
  validateIndexerState(config, data.indexerState);
  for (const side of [data.previous, data.next]) {
    if (side.nodes.length > 1) throw new Error("Invalid ordering response");
    for (const node of side.nodes) {
      if (!validId(node.troveId) || node.troveId === options.excludeId || !isFresh(node.observedAt)) {
        throw new Error("Invalid or stale ordering candidate");
      }
    }
  }
  const previous = data.previous.nodes[0]?.troveId ?? null;
  const next = data.next.nodes[0]?.troveId ?? null;
  const sorted = config.contracts.sorted_troves;
  async function neighbor(node: number | null, direction: "next" | "previous") {
    const method = node === null ? (direction === "next" ? "head" : "tail") : direction;
    let result = parseOptionalU32(await viewMethod(config, sorted, method, node === null ? {} : { trove_id: node }));
    if (result !== null && result === options.excludeId) {
      result = parseOptionalU32(await viewMethod(config, sorted, direction, { trove_id: result }));
    }
    return result;
  }
  const [forward, backward] = await Promise.all([neighbor(previous, "next"), neighbor(next, "previous")]);
  if (forward !== next || backward !== previous || (previous !== null && previous === next)) throw new Error("Indexer ordering is no longer adjacent");
  for (const [node, isPrevious] of [[previous, true], [next, false]] as const) {
    if (node === null) continue;
    if (!unwrapHostValue(await viewMethod(config, sorted, "contains", { trove_id: node }))) throw new Error("Ordering node removed");
    const raw = unwrapHostValue(await viewMethod(config, config.contracts.trove_manager, "latest_trove", { trove_id: node })) as { trove: { annual_interest_rate: unknown; batch_manager?: unknown } };
    const nodeRate = await effectiveTroveRate(config, raw.trove);
    const comparison = nodeRate < rate ? -1 : nodeRate > rate ? 1 : node < id ? -1 : node > id ? 1 : 0;
    if (isPrevious ? comparison > 0 : comparison < 0) throw new Error("Ordering rate changed");
  }
  return { previous_id: previous ?? undefined, next_id: next ?? undefined };
}
