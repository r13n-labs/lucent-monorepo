import type { NormalizedBranch } from "../../shared/config/deployment-types.js";
import type { TtlInventoryStateStore } from "../ports/inventory-state-store.js";
import type {
  TtlPersistentEventQuery,
  TtlPersistentEventSource,
} from "../ports/persistent-event-source.js";

export type TtlEventReplayResult = {
  branchId: string;
  pages: number;
  events: number;
  latestLedger: bigint;
  checkpointLedger: bigint;
  caughtUp: boolean;
  requiresStateReconciliation: boolean;
};

export class TtlInventoryEventReplay {
  constructor(
    private readonly source: TtlPersistentEventSource,
    private readonly store: TtlInventoryStateStore,
    private readonly maxPages: number,
  ) {
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 10_000) {
      throw new Error("TTL event replay page limit must be between 1 and 10000");
    }
  }

  async replay(branch: NormalizedBranch): Promise<TtlEventReplayResult> {
    const seed = this.store.getInventorySeed();
    const existing = this.store.getEventCheckpoint(branch.id);
    const coverageKind = seed ? "reviewed-seed" : "complete-history";
    const seedFingerprint = seed?.fingerprint ?? null;
    if (
      existing &&
      (existing.coverageKind !== coverageKind || existing.seedFingerprint !== seedFingerprint)
    ) {
      throw new Error(
        "TTL event checkpoint coverage does not match the configured inventory proof",
      );
    }
    if (
      !existing &&
      !seed &&
      branch.initialEventLedger === null &&
      (branch.initialEventCursor?.trim().length ?? 0) === 0
    ) {
      throw new Error(
        `branch ${branch.id} has neither complete-history event origin nor a reviewed inventory seed`,
      );
    }
    let query: TtlPersistentEventQuery = existing
      ? { cursor: existing.cursor }
      : seed
        ? { startLedger: seed.seedLedger + 1n }
        : branch.initialEventCursor
          ? { cursor: branch.initialEventCursor }
          : { startLedger: branch.initialEventLedger ?? 0n };
    let pages = 0;
    let events = 0;
    let latestLedger = existing?.ledger ?? 0n;
    let checkpointLedger = existing?.ledger ?? 0n;
    let fullPage = true;
    let requiresStateReconciliation = false;
    while (pages < this.maxPages && fullPage) {
      const page = await this.source.readPage(branch, query);
      this.store.commitEventPage({
        branchId: branch.id,
        events: page.events,
        discoveries: page.discoveries,
        checkpoint: {
          cursor: page.cursor,
          ledger: page.checkpointLedger,
          coverageKind,
          seedFingerprint,
          reconciliationRequired: page.requiresStateReconciliation,
        },
      });
      pages += 1;
      events += page.events.length;
      latestLedger = page.latestLedger;
      checkpointLedger = page.checkpointLedger;
      fullPage = page.fullPage;
      requiresStateReconciliation ||= page.requiresStateReconciliation;
      query = { cursor: page.cursor };
    }
    return {
      branchId: branch.id,
      pages,
      events,
      latestLedger,
      checkpointLedger,
      caughtUp: !fullPage,
      requiresStateReconciliation,
    };
  }
}
