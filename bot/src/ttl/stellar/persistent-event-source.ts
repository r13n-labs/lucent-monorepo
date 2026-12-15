import { Address } from "@stellar/stellar-sdk";
import type { rpc } from "@stellar/stellar-sdk";

import type { NormalizedBranch } from "../../shared/config/deployment-types.js";
import { eventCursorLedger } from "../../shared/stellar/event-cursor.js";
import { eventTopicText, isUnrepresentedTopic } from "../../shared/stellar/event-topics.js";
import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import type {
  TtlActorDiscovery,
  TtlDynamicActorKind,
  TtlPersistentEvent,
} from "../domain/inventory-state.js";
import {
  TtlEventCursorGapError,
  type TtlPersistentEventPage,
  type TtlPersistentEventQuery,
  type TtlPersistentEventSource,
} from "../ports/persistent-event-source.js";

type EventClassification = {
  discovery: { kind: TtlDynamicActorKind; actorId: string } | null;
  requiresStateReconciliation: boolean;
};

/**
 * An actor-bearing event whose actor the inventory cannot represent. Skipping it would leave that
 * actor out of the inventory, so its persistent storage would never be renewed and could expire.
 * The page is therefore not committed and the cursor does not advance until the event is reviewed.
 */
export class TtlUnrepresentableActorError extends Error {
  constructor(eventName: string, topic: string) {
    super(
      `TTL inventory cannot represent the actor of a ${eventName} event (topic ${topic.slice(0, 200)}); ` +
        "refusing to skip it because that actor's storage would never be renewed",
    );
    this.name = "TtlUnrepresentableActorError";
  }
}

function eventActor(subject: string | undefined, eventName: string): string {
  if (!subject) throw new Error(`${eventName} event is missing its actor topic`);
  if (isUnrepresentedTopic(subject)) throw new TtlUnrepresentableActorError(eventName, subject);
  try {
    Address.fromString(subject);
  } catch {
    throw new Error(`${eventName} event contains an invalid actor address`);
  }
  return subject;
}

export function classifyTtlPersistentEvent(
  contractId: string,
  topics: readonly string[],
  branch: NormalizedBranch,
): EventClassification {
  const root = topics[0] ?? "unknown";
  const action = topics[1] ?? "unknown";
  const subject = topics[2];
  if (
    contractId === branch.contracts.borrowerOperations &&
    root === "interest" &&
    (action === "batch_manager" || action === "batch_parameters")
  ) {
    return {
      discovery: {
        kind: "registered_batch_manager",
        actorId: eventActor(subject, `interest/${action}`),
      },
      requiresStateReconciliation: false,
    };
  }
  if (
    contractId === branch.contracts.stabilityPool &&
    root === "stability_pool" &&
    (action === "deposit" || action === "collateral_claimed")
  ) {
    return {
      discovery: {
        kind: "stability_depositor",
        actorId: eventActor(subject, `stability_pool/${action}`),
      },
      requiresStateReconciliation: false,
    };
  }
  if (
    contractId === branch.contracts.collateralSurplusPool &&
    root === "surplus" &&
    (action === "accounted" || action === "claimed")
  ) {
    return {
      discovery: {
        kind: "surplus_claimant",
        actorId: eventActor(subject, `surplus/${action}`),
      },
      requiresStateReconciliation: false,
    };
  }
  const requiresStateReconciliation =
    (contractId === branch.contracts.troveManager && root === "trove") ||
    contractId === branch.contracts.troveNft ||
    (contractId === branch.contracts.stabilityPool &&
      root === "stability_pool" &&
      action === "offset") ||
    (contractId === branch.contracts.borrowerOperations &&
      root === "interest" &&
      (action === "delegate" || action === "batch_membership"));
  return { discovery: null, requiresStateReconciliation };
}

function normalizeEvent(
  event: rpc.Api.EventResponse,
  branch: NormalizedBranch,
): {
  event: TtlPersistentEvent;
  discovery: TtlActorDiscovery | null;
  requiresStateReconciliation: boolean;
} {
  const topics = event.topic.map(eventTopicText);
  const contractId = event.contractId?.contractId() ?? "unknown";
  const classification = classifyTtlPersistentEvent(contractId, topics, branch);
  const normalized: TtlPersistentEvent = {
    id: event.id,
    ledger: BigInt(event.ledger),
    contractId,
    transactionHash: event.txHash,
    root: topics[0] ?? "unknown",
    action: topics[1] ?? "unknown",
    topics,
    processingResult:
      classification.discovery || classification.requiresStateReconciliation
        ? "relevant"
        : "ignored",
  };
  return {
    event: normalized,
    discovery: classification.discovery
      ? {
          eventId: event.id,
          ...classification.discovery,
          proofLedger: BigInt(event.ledger),
        }
      : null,
    requiresStateReconciliation: classification.requiresStateReconciliation,
  };
}

function relevantContractIds(branch: NormalizedBranch): string[] {
  return [
    branch.contracts.borrowerOperations,
    branch.contracts.troveManager,
    branch.contracts.stabilityPool,
    branch.contracts.collateralSurplusPool,
    branch.contracts.troveNft,
  ];
}

function isCursorGap(error: Error): boolean {
  return /cursor|start.?ledger|oldest ledger|retention|range.*ledger|before.*ledger/i.test(
    error.message,
  );
}

export class StellarTtlPersistentEventSource implements TtlPersistentEventSource {
  constructor(
    private readonly rpcPool: RpcPool,
    private readonly pageSize: number,
  ) {
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1_000) {
      throw new Error("TTL event page size must be between 1 and 1000");
    }
  }

  async readPage(
    branch: NormalizedBranch,
    query: TtlPersistentEventQuery,
  ): Promise<TtlPersistentEventPage> {
    if ("cursor" in query && query.cursor.trim() === "") {
      throw new Error("TTL event cursor must not be empty");
    }
    if (!("cursor" in query) && (query.startLedger < 0n || query.startLedger > 0xffff_ffffn)) {
      throw new Error("TTL event start ledger must be a u32");
    }
    try {
      return await this.rpcPool.withEndpoint(
        "read Lucent TTL inventory events",
        async (endpoint) => {
          const request: rpc.Api.GetEventsRequest =
            "cursor" in query
              ? {
                  filters: [{ type: "contract", contractIds: relevantContractIds(branch) }],
                  cursor: query.cursor,
                  limit: this.pageSize,
                }
              : {
                  filters: [{ type: "contract", contractIds: relevantContractIds(branch) }],
                  startLedger: Number(query.startLedger),
                  limit: this.pageSize,
                };
          const response = await endpoint.server.getEvents(request);
          if (!response.cursor) throw new Error("TTL event RPC returned no continuation cursor");
          if (!("cursor" in query) && query.startLedger < BigInt(response.oldestLedger)) {
            throw new TtlEventCursorGapError(
              `TTL event start ledger ${query.startLedger} predates retained ledger ${response.oldestLedger}`,
            );
          }
          // Current Stellar RPC versions omit the legacy success flag. Treating that as a failure
          // would hide every event, and the actors whose storage needs renewal with them.
          const normalized = response.events
            .filter(
              (event) => event.type === "contract" && event.inSuccessfulContractCall !== false,
            )
            .map((event) => normalizeEvent(event, branch));
          // A sparse scan can stop before the tip with fewer events than requested.
          const cursorLedger = eventCursorLedger(response.cursor);
          const fullPage =
            response.events.length >= this.pageSize ||
            (cursorLedger !== undefined && cursorLedger < BigInt(response.latestLedger));
          return {
            events: normalized.map((item) => item.event),
            discoveries: normalized.flatMap((item) => (item.discovery ? [item.discovery] : [])),
            cursor: response.cursor,
            checkpointLedger: fullPage
              ? (cursorLedger ?? BigInt(response.events.at(-1)?.ledger ?? response.oldestLedger))
              : BigInt(response.latestLedger),
            latestLedger: BigInt(response.latestLedger),
            oldestLedger: BigInt(response.oldestLedger),
            fullPage,
            requiresStateReconciliation: normalized.some(
              (item) => item.requiresStateReconciliation,
            ),
          };
        },
      );
    } catch (error) {
      if (error instanceof TtlEventCursorGapError) throw error;
      const normalized = error instanceof Error ? error : new Error(String(error));
      if (isCursorGap(normalized)) throw new TtlEventCursorGapError(normalized.message);
      throw normalized;
    }
  }
}
