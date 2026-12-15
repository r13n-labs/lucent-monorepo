import type { rpc } from "@stellar/stellar-sdk";

import { eventTopicText } from "../../shared/stellar/event-topics.js";
import { latestLedgerSequence } from "../../shared/stellar/ledger-sequence.js";
import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import type { NormalizedBranch } from "../config/types.js";
import type { ProtocolEvent, ProtocolEventFamily } from "../domain/protocol-event.js";
import {
  EventCursorGapError,
  type EventPage,
  type EventQuery,
  type EventSource,
} from "../ports/event-source.js";

function chunks<T>(values: readonly T[], size: number): T[][] {
  const output: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    output.push(values.slice(index, index + size));
  }
  return output;
}

const DIRECT_EVENT_FAMILIES = new Set<ProtocolEventFamily>([
  "trove",
  "price_feed",
  "risk",
  "liquidation",
  "redemption",
  "minting",
  "branch",
  "upgrade",
  "interest",
]);

export function classifyEventTopics(
  topics: readonly string[],
  source: "protocol" | "collateral-registry" = "protocol",
): {
  family: ProtocolEventFamily;
  action: string;
  troveId: number | null;
} {
  // Normalize events from the test oracle and historical deployments.
  const root = topics[0] === "oracle" ? "price_feed" : (topics[0] ?? "other");
  const action = topics[1] === "oracle_failure" ? "price_feed_failure" : (topics[1] ?? "unknown");
  if (source === "collateral-registry" && root === "branch") {
    return { family: "registry", action, troveId: null };
  }
  let family: ProtocolEventFamily;
  switch (root) {
    case "stability_pool":
      family = action === "roles_bound" ? "roles" : "stability-pool";
      break;
    case "registry":
    case "admin":
    case "factory":
      family = "registry";
      break;
    case "branch_manager":
    case "trove_manager":
    case "borrower_operations":
    case "trove_nft":
    case "default_pool":
      family = action === "roles_bound" || action === "bound" ? "roles" : "other";
      break;
    case "active_pool":
      family = action === "roles_bound" ? "roles" : action === "shutdown" ? "branch" : "other";
      break;
    case "surplus":
      family = action === "roles" ? "roles" : "other";
      break;
    default:
      family = DIRECT_EVENT_FAMILIES.has(root as ProtocolEventFamily)
        ? (root as ProtocolEventFamily)
        : "other";
  }

  const possibleId = topics[2];
  const numericId = possibleId === undefined ? Number.NaN : Number(possibleId);
  const troveId =
    (family === "trove" || family === "interest") &&
    Number.isInteger(numericId) &&
    numericId >= 0 &&
    numericId <= 0xffff_ffff
      ? numericId
      : null;
  return { family, action, troveId };
}

function normalizedContractId(event: rpc.Api.EventResponse): string {
  return event.contractId?.contractId() ?? "unknown";
}

function normalizeEvent(event: rpc.Api.EventResponse, branch: NormalizedBranch): ProtocolEvent {
  const topics = event.topic.map(eventTopicText);
  const contractId = normalizedContractId(event);
  const classified = classifyEventTopics(
    topics,
    contractId === branch.contracts.collateralRegistry ? "collateral-registry" : "protocol",
  );
  return {
    id: event.id,
    ledger: BigInt(event.ledger),
    closedAt: event.ledgerClosedAt,
    contractId,
    transactionHash: event.txHash,
    family: classified.family,
    action: classified.action,
    topics,
    troveId: classified.troveId,
  };
}

function contractIds(branch: NormalizedBranch): string[] {
  return [...new Set(Object.values(branch.contracts))];
}

// Stellar RPC cursors encode a signed 64-bit TOID (ledger in the high 32
// bits) and a u32 event index. This recovers legacy checkpoints that stored
// only a cursor. Unknown formats stay retryable rather than guessing.
// https://github.com/stellar/go-stellar-sdk/blob/main/protocols/rpc/cursor.go
function requestedLedger(query: EventQuery): bigint | undefined {
  if ("startLedger" in query) return query.startLedger;
  const parts = /^(\d{1,19})-(\d{1,10})$/.exec(query.cursor);
  if (parts) {
    const toid = BigInt(parts[1]!);
    const eventIndex = BigInt(parts[2]!);
    if (toid <= 0x7fff_ffff_ffff_ffffn && eventIndex <= 0xffff_ffffn) return toid >> 32n;
  }
  return query.checkpointLedger;
}

// Only the RPC's explicit range response can establish lost history. A
// malformed page, timeout, ahead-of-head cursor, or mixed endpoint failure
// must leave the durable cursor intact for a retry.
function retentionGap(error: unknown, query: EventQuery): boolean {
  if (!error || typeof error !== "object") return false;
  const response = error as { code?: unknown; message?: unknown };
  if (response.code !== -32600 || typeof response.message !== "string") return false;
  const range = /^startLedger must be within the ledger range: (\d+) - (\d+)$/.exec(
    response.message,
  );
  const ledger = requestedLedger(query);
  return range !== null && ledger !== undefined && ledger < BigInt(range[1]!);
}

function allRetentionGaps(error: unknown): boolean {
  if (error instanceof EventCursorGapError) return true;
  return (
    error instanceof AggregateError &&
    error.errors.length > 0 &&
    error.errors.every(allRetentionGaps)
  );
}

export class StellarEventSource implements EventSource {
  constructor(
    private readonly rpcPool: RpcPool,
    private readonly pageSize: number,
  ) {}

  async latestLedger(): Promise<bigint> {
    return this.rpcPool.withEndpoint("read latest event ledger", async (endpoint) => {
      return BigInt(await latestLedgerSequence(endpoint.server));
    });
  }

  async readPage(branch: NormalizedBranch, query: EventQuery): Promise<EventPage> {
    try {
      return await this.rpcPool.withEndpoint("read Lucent events", async (endpoint) => {
        const filters = chunks(contractIds(branch), 5).map((ids) => ({
          type: "contract" as const,
          contractIds: ids,
        }));
        const request: rpc.Api.GetEventsRequest =
          "cursor" in query
            ? { filters, cursor: query.cursor, limit: this.pageSize }
            : { filters, startLedger: Number(query.startLedger), limit: this.pageSize };
        const response = await endpoint.server.getEvents(request).catch((error: unknown) => {
          if (retentionGap(error, query))
            throw new EventCursorGapError("event history is no longer retained");
          throw error;
        });
        if (!("cursor" in response) || !response.cursor) {
          throw new Error("event RPC returned no continuation cursor");
        }
        const ledger = requestedLedger(query);
        if (ledger !== undefined && ledger < BigInt(response.oldestLedger)) {
          throw new EventCursorGapError(
            `event start ledger ${ledger} predates retained ledger ${response.oldestLedger}`,
          );
        }
        // Newer Stellar RPC versions omit the legacy success flag for contract
        // events. Keep rejecting explicit failures from older RPCs.
        const events = response.events
          .filter((event) => event.type === "contract" && event.inSuccessfulContractCall !== false)
          .map((event) => normalizeEvent(event, branch));
        // A sparse scan can return fewer events than requested and still stop
        // thousands of ledgers before the tip. Never checkpoint past the scan.
        const cursorLedger = requestedLedger({ cursor: response.cursor });
        const fullPage =
          response.events.length >= this.pageSize ||
          (cursorLedger !== undefined && cursorLedger < BigInt(response.latestLedger));
        const checkpointLedger = fullPage
          ? (cursorLedger ?? BigInt(response.events.at(-1)?.ledger ?? response.oldestLedger))
          : BigInt(response.latestLedger);
        return {
          events,
          checkpoint: { cursor: response.cursor, ledger: checkpointLedger },
          latestLedger: BigInt(response.latestLedger),
          oldestLedger: BigInt(response.oldestLedger),
          fullPage,
        };
      });
    } catch (error) {
      if (allRetentionGaps(error))
        throw new EventCursorGapError("event history is no longer retained on available RPCs");
      const normalized = error instanceof Error ? error : new Error(String(error));
      throw normalized;
    }
  }
}
