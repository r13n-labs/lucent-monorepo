import type { NormalizedBranch } from "../config/types.js";
import type { EventCheckpoint, ProtocolEvent } from "../domain/protocol-event.js";

export type EventQuery =
  | { startLedger: bigint; cursor?: never }
  | { cursor: string; checkpointLedger?: bigint; startLedger?: never };

export type EventPage = {
  events: ProtocolEvent[];
  checkpoint: EventCheckpoint;
  latestLedger: bigint;
  oldestLedger: bigint;
  fullPage: boolean;
};

export interface EventSource {
  latestLedger(): Promise<bigint>;
  readPage(branch: NormalizedBranch, query: EventQuery): Promise<EventPage>;
}

export class EventCursorGapError extends Error {
  override readonly name = "EventCursorGapError";
}
