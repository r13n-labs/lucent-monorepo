import type { NormalizedBranch } from "../../shared/config/deployment-types.js";
import type { TtlActorDiscovery, TtlPersistentEvent } from "../domain/inventory-state.js";

export type TtlPersistentEventQuery =
  | { startLedger: bigint; cursor?: never }
  | { cursor: string; startLedger?: never };

export type TtlPersistentEventPage = {
  events: TtlPersistentEvent[];
  discoveries: TtlActorDiscovery[];
  cursor: string;
  checkpointLedger: bigint;
  latestLedger: bigint;
  oldestLedger: bigint;
  fullPage: boolean;
  requiresStateReconciliation: boolean;
};

export interface TtlPersistentEventSource {
  readPage(
    branch: NormalizedBranch,
    query: TtlPersistentEventQuery,
  ): Promise<TtlPersistentEventPage>;
}

export class TtlEventCursorGapError extends Error {
  override readonly name = "TtlEventCursorGapError";
}
