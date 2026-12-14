import { effectiveTroveRate } from "./trove-rate.ts";
import type { SanitizedDeployment } from "@/config/types.ts";

import { viewMethod } from "./clients.ts";
import { fetchIndexedOrderingHint } from "./indexer-ordering.ts";
import {
  orderingHintForRate,
  parseOptionalU32,
  unwrapHostValue,
  type OrderingHint,
  type OrderingHintOptions,
  type SortedNode,
} from "./ordering-hint.ts";

const MAX_WALK = 64;

export async function fetchOpenVaultOrderingHint(
  config: SanitizedDeployment,
  annualRate: bigint,
  options: OrderingHintOptions = {},
): Promise<OrderingHint> {
  if (config.indexer) {
    try {
      return await fetchIndexedOrderingHint(config, annualRate, options);
    } catch (error) {
      // Stale/missing/mismatched indexer: bounded authoritative RPC fallback.
      // Surfaced because an unreported fallback looks identical to success
      // apart from the extra RPC round trips it costs.
      console.warn("Indexer ordering hint unavailable, falling back to RPC walk:", error);
    }
  }
  const sorted = config.contracts.sorted_troves;
  const head = parseOptionalU32(await viewMethod<unknown>(config, sorted, "head"));
  if (head === null) {
    return {};
  }
  const tail = parseOptionalU32(await viewMethod<unknown>(config, sorted, "tail"));
  const nodes: SortedNode[] = [];
  let current: number | null = head;
  let reachedEnd = false;
  for (let step = 0; step < MAX_WALK && current !== null; step += 1) {
    const latest = unwrapHostValue(
      await viewMethod<unknown>(config, config.contracts.trove_manager, "latest_trove", {
        trove_id: current,
      }),
    );
    const record = latest && typeof latest === "object" ? (latest as Record<string, unknown>) : {};
    const trove =
      record.trove && typeof record.trove === "object"
        ? (record.trove as Record<string, unknown>)
        : {};
    nodes.push({
      id: current,
      annualRate: await effectiveTroveRate(config, trove),
    });
    current = parseOptionalU32(
      await viewMethod<unknown>(config, sorted, "next", { trove_id: current }),
    );
    if (current === null) {
      reachedEnd = true;
    }
  }
  if (!reachedEnd) {
    throw new Error(
      `SortedTroves walk stopped after ${nodes.length} vaults without reaching the tail.`,
    );
  }
  const hint = orderingHintForRate(nodes, annualRate, options);
  const effectiveTail = tail === options.excludeId ? nodes.filter((node) => node.id !== options.excludeId).at(-1)?.id : tail;
  if (hint.next_id === undefined && hint.previous_id !== undefined && hint.previous_id !== effectiveTail) {
    throw new Error(
      `Ordering hint tail ${hint.previous_id} does not match SortedTroves tail ${tail}.`,
    );
  }
  return hint;
}
