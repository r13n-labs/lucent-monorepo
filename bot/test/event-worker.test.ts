import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rpc } from "@stellar/stellar-sdk";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { NormalizedBranch } from "../src/liquidation/config/types.js";
import type { ProtocolEvent } from "../src/liquidation/domain/protocol-event.js";
import { BotMetrics } from "../src/liquidation/observability/metrics.js";
import {
  EventCursorGapError,
  type EventPage,
  type EventQuery,
  type EventSource,
} from "../src/liquidation/ports/event-source.js";
import type {
  BranchPolicy,
  LucentReader,
  SortedTroveIds,
} from "../src/liquidation/ports/lucent-reader.js";
import { BranchWorker } from "../src/liquidation/services/branch-worker.js";
import { Reconciler } from "../src/liquidation/services/reconciler.js";
import { StellarEventSource } from "../src/liquidation/stellar/event-source.js";
import { SqliteStore } from "../src/liquidation/storage/sqlite-store.js";
import { AlertManager } from "../src/shared/observability/alert-manager.js";
import type { AlertSink, OperationalAlert } from "../src/shared/observability/alert-sink.js";
import { RpcPool } from "../src/shared/stellar/rpc-pool.js";
import { branch, policy } from "./helpers.js";

const directories: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

class MemoryAlerts implements AlertSink {
  readonly values: OperationalAlert[] = [];
  fail = false;

  async send(alert: OperationalAlert): Promise<void> {
    if (this.fail) throw new Error("alert transport unavailable");
    this.values.push(alert);
  }
}

class MutableReader implements LucentReader {
  collateral = 200n;
  ledger = 100n;
  sortedReads = 0;

  async readBranchPolicy(_branch: NormalizedBranch): Promise<BranchPolicy> {
    return { ...policy, ledger: this.ledger };
  }

  async readSortedTroveIds(_branch: NormalizedBranch, _maxNodes: number): Promise<SortedTroveIds> {
    this.sortedReads += 1;
    return { ids: [1], declaredSize: 1n };
  }

  async readLatestTrove(_branch: NormalizedBranch, troveId: number) {
    return {
      id: troveId,
      status: "Active" as const,
      entireCollateral: this.collateral,
      entireDebt: 100n,
      annualInterestRate: 1n,
      updatedAt: this.ledger,
    };
  }
}

type QueuedPage = EventPage | Error | (() => EventPage);

class QueuedEventSource implements EventSource {
  readonly queries: EventQuery[] = [];

  constructor(
    readonly pages: QueuedPage[],
    private readonly latest = 100n,
  ) {}

  async latestLedger(): Promise<bigint> {
    return this.latest;
  }

  async readPage(_branch: NormalizedBranch, query: EventQuery): Promise<EventPage> {
    this.queries.push(query);
    const next = this.pages.shift();
    if (!next) throw new Error("no queued event page");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next;
  }
}

function event(overrides: Partial<ProtocolEvent> = {}): ProtocolEvent {
  return {
    id: "event-1",
    ledger: 101n,
    closedAt: "2026-09-06T00:00:00Z",
    contractId: branch.contracts.troveManager,
    transactionHash: "a".repeat(64),
    family: "trove",
    action: "updated",
    topics: ["trove", "updated", "1"],
    troveId: 1,
    ...overrides,
  };
}

function page(
  cursor: string,
  ledger: bigint,
  events: ProtocolEvent[] = [],
  fullPage = false,
): EventPage {
  return {
    events,
    checkpoint: { cursor, ledger },
    latestLedger: ledger,
    oldestLedger: 1n,
    fullPage,
  };
}

function setup(
  source: EventSource,
  reader = new MutableReader(),
  intervals = { poll: 60_000, reconcile: 300_000 },
  workerBranch = branch,
) {
  const directory = mkdtempSync(join(tmpdir(), "lucent-event-worker-"));
  directories.push(directory);
  const databasePath = join(directory, "state.sqlite");
  const store = new SqliteStore(databasePath);
  store.registerBranch(branch, "fingerprint");
  const app = Fastify({ logger: false });
  const sink = new MemoryAlerts();
  const alerts = new AlertManager(sink, app.log, 1_000);
  const metrics = new BotMetrics("local");
  const reconciler = new Reconciler(reader, store, 2, 100, 11_000n);
  const worker = new BranchWorker(
    workerBranch,
    reconciler,
    source,
    store,
    metrics,
    alerts,
    app.log,
    intervals.poll,
    intervals.reconcile,
    10,
  );
  return { store, reader, sink, metrics, worker, app, databasePath };
}

describe("event-driven branch worker", () => {
  it("replays an event created during the startup scan before publishing readiness", async () => {
    const reader = new MutableReader();
    const source = new QueuedEventSource([
      page("cursor-100", 100n),
      () => {
        reader.collateral = 50n;
        reader.ledger = 101n;
        return page("cursor-101", 101n, [event()]);
      },
      page("cursor-102", 102n),
    ]);
    const context = setup(source, reader);

    await context.worker.start();

    expect(context.store.getBranchState(branch.id)).toMatchObject({
      ready: true,
      eventCursor: "cursor-102",
      eventLedger: 102n,
    });
    expect(context.store.getTrove(branch.id, 1)).toMatchObject({
      entireCollateral: 50n,
      liquidatable: true,
    });
    expect(source.queries).toEqual([
      { startLedger: 100n },
      { cursor: "cursor-100", checkpointLedger: 100n },
      { cursor: "cursor-101", checkpointLedger: 101n },
    ]);
    context.worker.stop();
    await context.app.close();
    context.store.close();
  });

  it("resumes the committed cursor and incrementally refreshes a named trove", async () => {
    const reader = new MutableReader();
    const source = new QueuedEventSource([
      page("cursor-100", 100n),
      page("cursor-101", 101n),
      () => {
        reader.collateral = 50n;
        reader.ledger = 102n;
        return page("cursor-102", 102n, [event({ ledger: 102n })]);
      },
    ]);
    const context = setup(source, reader);
    await context.worker.start();
    await context.worker.pollNow();

    expect(context.store.getBranchState(branch.id)).toMatchObject({
      eventCursor: "cursor-102",
      eventLedger: 102n,
    });
    expect(context.store.getTrove(branch.id, 1)?.liquidatable).toBe(true);
    expect(context.sink.values).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ eventClass: "protocol_trove" }),
        expect.objectContaining({ eventClass: "candidate_liquidatable" }),
      ]),
    );
    context.worker.stop();
    await context.app.close();
    context.store.close();
  });

  it.each(["upgrade", "price_feed"] as const)(
    "retries transient errors from the saved cursor and applies %s safety events",
    async (family) => {
      const source = new QueuedEventSource([
        page("saved", 100n),
        page("saved", 100n),
        new AggregateError(
          [new Error("event RPC returned no continuation cursor")],
          "event RPC returned no continuation cursor",
        ),
        page("after-safety", 101n, [
          event({
            family,
            action: family === "upgrade" ? "execute" : "terminal_failure",
            troveId: null,
            topics: [family, "execute", "unapproved"],
          }),
        ]),
      ]);
      const context = setup(source);
      await context.worker.start();
      await expect(context.worker.pollNow()).rejects.toThrow(/no continuation cursor/);
      expect(context.store.getBranchState(branch.id)?.eventCursor).toBe("saved");
      context.reader.ledger = 101n;
      await context.worker.pollNow();
      expect(source.queries.slice(-2)).toEqual([
        { cursor: "saved", checkpointLedger: 100n },
        { cursor: "saved", checkpointLedger: 100n },
      ]);
      const state = context.store.getBranchState(branch.id);
      expect(
        family === "upgrade" ? state?.compatibilityBlocked : state?.executionBlockedReason !== null,
      ).toBe(true);
      expect(context.sink.values.some((alert) => alert.eventClass === "event_gap")).toBe(false);
      context.worker.stop();
      await context.app.close();
      context.store.close();
    },
  );

  it("supplies the configured ledger with an initial cursor and recovers its retention gap", async () => {
    const source = new QueuedEventSource(
      [
        new EventCursorGapError("cursor is outside retention"),
        page("fresh-200", 200n),
        page("fresh-201", 201n),
      ],
      200n,
    );
    const context = setup(source, new MutableReader(), undefined, {
      ...branch,
      initialEventCursor: "initial",
      initialEventLedger: 10n,
    });
    try {
      await context.worker.start();
      expect(source.queries).toEqual([
        { cursor: "initial", checkpointLedger: 10n },
        { startLedger: 200n },
        { cursor: "fresh-200", checkpointLedger: 200n },
      ]);
      expect(context.store.getBranchState(branch.id)?.ready).toBe(true);
    } finally {
      context.worker.stop();
      await context.app.close();
      context.store.close();
    }
  });
  it("resynchronizes a legacy persisted cursor whose ledger is null", async () => {
    const expired = "0000000004294967296-0000000000";
    const fresh = `${200n << 32n}-0`;
    const getEvents = vi
      .spyOn(rpc.Server.prototype, "getEvents")
      .mockRejectedValueOnce({
        code: -32600,
        message: "startLedger must be within the ledger range: 100 - 200",
      })
      .mockResolvedValue({
        events: [],
        cursor: fresh,
        oldestLedger: 100,
        latestLedger: 200,
        latestLedgerCloseTime: "1000",
        oldestLedgerCloseTime: "500",
      });
    // The event source reads only the sequence, so it asks getHealth, not the 1.9 MB ledger.
    const getLatestLedger = vi.spyOn(rpc.Server.prototype, "getLatestLedger");
    vi.spyOn(rpc.Server.prototype, "getHealth").mockResolvedValue({
      status: "healthy",
      latestLedger: 200,
      oldestLedger: 1,
      ledgerRetentionWindow: 199,
    });
    const context = setup(new StellarEventSource(new RpcPool(["http://first.invalid"]), 10));
    context.store.commitEventPage({
      branchId: branch.id,
      checkpoint: { cursor: expired, ledger: 1n },
      events: [],
      update: null,
    });
    const legacy = new Database(context.databasePath);
    legacy
      .prepare("UPDATE branch_state SET event_ledger = NULL WHERE branch_id = ?")
      .run(branch.id);
    legacy.close();
    try {
      expect(context.store.getBranchState(branch.id)?.eventLedger).toBeNull();
      await context.worker.start();
      expect(
        getEvents.mock.calls.map(([query]) =>
          "cursor" in query ? query.cursor : query.startLedger,
        ),
      ).toEqual([expired, 200, fresh]);
      expect(context.store.getBranchState(branch.id)).toMatchObject({
        ready: true,
        eventCursor: fresh,
        eventLedger: 200n,
      });
      expect(context.sink.values.some((alert) => alert.eventClass === "event_gap")).toBe(true);
      expect(getLatestLedger).not.toHaveBeenCalled();
    } finally {
      context.worker.stop();
      await context.app.close();
      context.store.close();
    }
  });
  it("falls back to a fresh scan after a rejected persisted cursor", async () => {
    const source = new QueuedEventSource(
      [
        new EventCursorGapError("cursor is outside retention"),
        page("fresh-200", 200n),
        page("fresh-201", 201n),
      ],
      200n,
    );
    const context = setup(source);
    context.store.commitEventPage({
      branchId: branch.id,
      checkpoint: { cursor: "expired", ledger: 10n },
      events: [],
      update: null,
    });

    await context.worker.start();

    expect(source.queries).toEqual([
      { cursor: "expired", checkpointLedger: 10n },
      { startLedger: 200n },
      { cursor: "fresh-200", checkpointLedger: 200n },
    ]);
    expect(context.store.getBranchState(branch.id)).toMatchObject({
      ready: true,
      eventCursor: "fresh-201",
    });
    expect(context.sink.values).toEqual(
      expect.arrayContaining([expect.objectContaining({ eventClass: "event_gap" })]),
    );
    context.worker.stop();
    await context.app.close();
    context.store.close();
  });

  it("durably blocks an unapproved executed upgrade", async () => {
    const upgrade = event({
      id: "upgrade-1",
      contractId: branch.contracts.branchManager,
      family: "upgrade",
      action: "execute",
      topics: ["upgrade", "execute", "f".repeat(64)],
      troveId: null,
    });
    const source = new QueuedEventSource([
      page("cursor-101", 101n, [upgrade]),
      page("cursor-102", 102n),
    ]);
    const reader = new MutableReader();
    reader.ledger = 101n;
    const context = setup(source, reader);

    await context.worker.start();

    expect(context.store.getBranchState(branch.id)).toMatchObject({
      ready: false,
      compatibility: "incompatible",
      compatibilityBlocked: true,
    });
    context.worker.stop();
    await context.app.close();
    context.store.close();
  });

  it("keeps a terminal price-feed failure fail-closed across later policy refreshes", async () => {
    const failure = event({
      id: "priceFeed-failure",
      contractId: branch.contracts.priceFeed,
      family: "price_feed",
      action: "failure_reported",
      topics: ["price_feed", "failure_reported"],
      troveId: null,
    });
    const source = new QueuedEventSource([
      page("cursor-101", 101n, [failure]),
      page("cursor-102", 102n),
    ]);
    const reader = new MutableReader();
    reader.ledger = 101n;
    const context = setup(source, reader);

    await context.worker.start();
    await context.worker.refreshPolicyNow();

    expect(context.store.getBranchState(branch.id)).toMatchObject({
      ready: false,
      executionBlockedReason:
        "terminal price-feed failure permanently disables liquidation execution for this branch",
    });
    context.worker.stop();
    await context.app.close();
    context.store.close();
  });

  it("does not advance the cursor when refreshed state is behind an event", async () => {
    const reader = new MutableReader();
    const source = new QueuedEventSource([page("cursor-100", 100n), page("cursor-101", 101n)]);
    const context = setup(source, reader);
    await context.worker.start();
    reader.ledger = 101n;
    source.pages.push(page("cursor-102", 102n, [event({ ledger: 102n })]));

    await expect(context.worker.pollNow()).rejects.toThrow(
      "event refresh ledger 101 did not reach event ledger 102",
    );
    expect(context.store.getBranchState(branch.id)?.eventCursor).toBe("cursor-101");

    reader.ledger = 102n;
    source.pages.push(page("cursor-102", 102n, [event({ ledger: 102n })]));
    await context.worker.pollNow();
    expect(context.store.getBranchState(branch.id)?.eventCursor).toBe("cursor-102");
    context.worker.stop();
    await context.app.close();
    context.store.close();
  });

  it("retries a durably queued protocol alert after transport recovery", async () => {
    const reader = new MutableReader();
    reader.ledger = 101n;
    const source = new QueuedEventSource([
      page("cursor-101", 101n, [event()]),
      page("cursor-102", 102n),
    ]);
    const context = setup(source, reader);
    context.sink.fail = true;
    await context.worker.start();

    expect(context.store.getBranchState(branch.id)?.eventCursor).toBe("cursor-102");
    expect(context.store.listPendingAlerts(branch.id, 10)).toHaveLength(1);
    context.sink.fail = false;
    source.pages.push(page("cursor-103", 103n));
    await context.worker.pollNow();

    expect(context.store.listPendingAlerts(branch.id, 10)).toEqual([]);
    expect(context.sink.values).toEqual(
      expect.arrayContaining([expect.objectContaining({ eventClass: "protocol_trove" })]),
    );
    context.worker.stop();
    await context.app.close();
    context.store.close();
  });

  it("runs a due full reconciliation after an aligned event poll", async () => {
    vi.useFakeTimers();
    const reader = new MutableReader();
    const source = new QueuedEventSource([
      page("cursor-100", 100n),
      page("cursor-101", 101n),
      page("cursor-102", 102n),
      page("cursor-103", 103n),
      page("cursor-104", 104n),
      page("cursor-105", 105n),
    ]);
    const context = setup(source, reader, { poll: 5, reconcile: 10 });
    await context.worker.start();
    expect(reader.sortedReads).toBe(1);

    await vi.advanceTimersByTimeAsync(10);

    expect(reader.sortedReads).toBe(2);
    context.worker.stop();
    await context.app.close();
    context.store.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
});
