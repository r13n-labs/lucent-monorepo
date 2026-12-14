import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { NormalizedBranch } from "../src/liquidation/config/types.js";
import { BotMetrics } from "../src/liquidation/observability/metrics.js";
import type { EventPage, EventQuery, EventSource } from "../src/liquidation/ports/event-source.js";
import type {
  BranchPolicy,
  LucentReader,
  SortedTroveIds,
} from "../src/liquidation/ports/lucent-reader.js";
import { BranchWorker } from "../src/liquidation/services/branch-worker.js";
import { LedgerProgress } from "../src/liquidation/services/ledger-progress.js";
import { Reconciler } from "../src/liquidation/services/reconciler.js";
import { SqliteStore } from "../src/liquidation/storage/sqlite-store.js";
import { AlertManager } from "../src/shared/observability/alert-manager.js";
import { NullAlertSink } from "../src/shared/observability/alert-manager.js";
import { branch, policy } from "./helpers.js";

const directories: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** Contract reads see `ledger` and `collateral`; counts every policy read. */
class World implements LucentReader {
  price = policy.effectivePrice;
  ledger = 100n;
  policyReads = 0;

  async readBranchPolicy(_branch: NormalizedBranch): Promise<BranchPolicy> {
    this.policyReads += 1;
    return { ...policy, effectivePrice: this.price, ledger: this.ledger };
  }

  async readSortedTroveIds(_branch: NormalizedBranch, _maxNodes: number): Promise<SortedTroveIds> {
    return { ids: [1], declaredSize: 1n };
  }

  async readLatestTrove(_branch: NormalizedBranch, troveId: number) {
    return {
      id: troveId,
      status: "Active" as const,
      entireCollateral: 200n,
      entireDebt: 100n,
      annualInterestRate: 1n,
      updatedAt: this.ledger,
    };
  }
}

/** An event endpoint whose tip and `getHealth` ledger the test sets; pages carry no events. */
class Endpoint implements EventSource {
  tip = 100n;
  health: bigint | Error = 100n;
  healthReads = 0;

  async latestLedger(): Promise<bigint> {
    this.healthReads += 1;
    if (this.health instanceof Error) throw this.health;
    return this.health;
  }

  async readPage(_branch: NormalizedBranch, _query: EventQuery): Promise<EventPage> {
    return {
      events: [],
      checkpoint: { cursor: `cursor-${this.tip}`, ledger: this.tip },
      latestLedger: this.tip,
      oldestLedger: 1n,
      fullPage: false,
    };
  }
}

async function rig() {
  const directory = mkdtempSync(join(tmpdir(), "lucent-ledger-stall-"));
  directories.push(directory);
  const store = new SqliteStore(join(directory, "state.sqlite"));
  store.registerBranch(branch, "fingerprint");
  const world = new World();
  const endpoint = new Endpoint();
  const progress = new LedgerProgress();
  const logger = Fastify({ logger: false }).log;
  const worker = new BranchWorker(
    branch,
    new Reconciler(world, store, 2, 100, 11_000n),
    endpoint,
    store,
    new BotMetrics("local"),
    new AlertManager(new NullAlertSink(), logger, 1_000),
    logger,
    60_000,
    300_000,
    10,
    {},
    progress,
  );
  await worker.start();
  return { store, world, endpoint, progress, worker };
}

const tick = async (context: Awaited<ReturnType<typeof rig>>, ms = 5_000) => {
  vi.advanceTimersByTime(ms);
  await context.worker.eventCycleNow();
};

describe("liquidation detection with a stalled event tip", () => {
  it("detects an eventless price crossing within one ledger interval of the stored policy", async () => {
    const context = await rig();
    expect(context.store.getTrove(branch.id, 1)?.liquidatable).toBe(false);
    // The price drops at ledger 101 with no event emitted. The events endpoint and getHealth stay at 100.
    context.world.ledger = 101n;
    context.world.price = policy.effectivePrice / 4n;
    const readsBefore = context.world.policyReads;

    await tick(context); // 5 s after the policy read: inside the bound, still skipped.
    expect(context.world.policyReads).toBe(readsBefore);
    await tick(context); // 10 s: the bound has expired, so the policy is read again.
    expect(context.world.policyReads).toBe(readsBefore + 1);
    expect(context.store.getTrove(branch.id, 1)?.liquidatable).toBe(true);
    expect(context.store.getBranchState(branch.id)?.latestLedger).toBe(101n);
    context.store.close();
  });

  it("refreshes at once when the independent ledger is ahead of the stored policy", async () => {
    const context = await rig();
    context.world.ledger = 101n;
    context.world.price = policy.effectivePrice / 4n;
    context.endpoint.health = 101n; // getHealth sees 101 while the event tip is stuck at 100

    await tick(context);
    expect(context.store.getTrove(branch.id, 1)?.liquidatable).toBe(true);
    context.store.close();
  });

  it("refreshes when getHealth fails instead of trusting the event tip", async () => {
    const context = await rig();
    context.world.ledger = 101n;
    context.world.price = policy.effectivePrice / 4n;
    context.endpoint.health = new Error("getHealth unavailable");
    const reads = context.world.policyReads;

    await tick(context);
    expect(context.world.policyReads).toBe(reads + 1);
    expect(context.store.getTrove(branch.id, 1)?.liquidatable).toBe(true);
    context.store.close();
  });

  it("refreshes when the event tip goes backwards", async () => {
    const context = await rig();
    context.endpoint.tip = 101n;
    context.endpoint.health = 101n;
    context.world.ledger = 101n;
    await tick(context); // advanced: refresh at 101
    const reads = context.world.policyReads;
    context.endpoint.tip = 99n; // a lagging replica answers
    context.world.ledger = 102n;
    context.world.price = policy.effectivePrice / 4n;
    await tick(context, 1_000); // well inside the bound, but the tip regressed
    expect(context.world.policyReads).toBe(reads + 1);
    expect(context.store.getTrove(branch.id, 1)?.liquidatable).toBe(true);
    context.store.close();
  });

  it("still skips when a tip that advances every ledger shows nothing new", async () => {
    const context = await rig();
    context.endpoint.tip = 101n;
    context.endpoint.health = 101n;
    context.world.ledger = 101n;
    await tick(context);
    const reads = context.world.policyReads;
    const healthReads = context.endpoint.healthReads;

    await tick(context, 1_000); // no new ledger, tip and getHealth agree, policy is fresh
    expect(context.world.policyReads).toBe(reads);
    expect(context.endpoint.healthReads).toBe(healthReads + 1);

    context.endpoint.tip = 102n;
    context.endpoint.health = 102n;
    context.world.ledger = 102n;
    await tick(context, 1_000); // the tip advanced: refresh with no getHealth needed
    expect(context.world.policyReads).toBe(reads + 1);
    expect(context.endpoint.healthReads).toBe(healthReads + 1);
    context.store.close();
  });

  it("reports that ledger progress is unknown when no source advances", async () => {
    const context = await rig();
    await tick(context);
    expect(context.progress.readinessReason(branch.id)).toBeNull();
    for (let index = 0; index < 6; index += 1) await tick(context);
    expect(context.progress.readinessReason(branch.id)).toMatch(
      /^xlm ledger progress unknown: no new ledger observed for \d+s$/,
    );
    context.world.ledger = 101n;
    await tick(context);
    expect(context.progress.readinessReason(branch.id)).toBeNull();
    context.store.close();
  });
});
