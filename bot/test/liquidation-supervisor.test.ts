import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/liquidation/config/schema.js";
import type { NormalizedBranch } from "../src/liquidation/config/types.js";
import { BotMetrics } from "../src/liquidation/observability/metrics.js";
import type { EventPage, EventQuery, EventSource } from "../src/liquidation/ports/event-source.js";
import type {
  BranchPolicy,
  LucentReader,
  SortedTroveIds,
} from "../src/liquidation/ports/lucent-reader.js";
import { LiquidationSupervisor } from "../src/liquidation/services/supervisor.js";
import { SqliteStore } from "../src/liquidation/storage/sqlite-store.js";
import { AlertManager, NullAlertSink } from "../src/shared/observability/alert-manager.js";
import { policy } from "./helpers.js";

const directories: string[] = [];
const viewer = "GAOOEZW2KCYC34NQAXCPCYIHW2BKKVBODVOXGNGYEHLJ4OIU5O7HYBGM";

afterEach(() => {
  vi.useRealTimers();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

class FakeReader implements LucentReader {
  async readBranchPolicy(_branch: NormalizedBranch): Promise<BranchPolicy> {
    return policy;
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
      updatedAt: 1n,
    };
  }
}

class RecoveringEventSource implements EventSource {
  latestCalls = 0;
  pageCalls = 0;

  async latestLedger(): Promise<bigint> {
    this.latestCalls += 1;
    if (this.latestCalls === 1) throw new Error("temporary RPC outage");
    return 123n;
  }

  async readPage(_branch: NormalizedBranch, _query: EventQuery): Promise<EventPage> {
    this.pageCalls += 1;
    return {
      events: [],
      checkpoint: { cursor: `cursor-${this.pageCalls}`, ledger: 123n },
      latestLedger: 123n,
      oldestLedger: 1n,
      fullPage: false,
    };
  }
}

class FailingEventSource implements EventSource {
  async latestLedger(): Promise<bigint> {
    throw new AggregateError([new Error("RPC unavailable")], "all read RPCs failed");
  }

  async readPage(_branch: NormalizedBranch, _query: EventQuery): Promise<EventPage> {
    throw new Error("unexpected event-page call");
  }
}

describe("liquidation branch supervisor", () => {
  it("restarts a failed worker with bounded backoff", async () => {
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), "lucent-supervisor-test-"));
    directories.push(directory);
    const config = loadConfig({
      LUCENT_ENV: "testnet",
      LUCENT_RPC_URLS: "https://rpc.example.test",
      LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
      LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
      VIEWER_PUBLIC_KEY: viewer,
      DATA_PATH: join(directory, "state.sqlite"),
      POLL_INTERVAL_MS: "60000",
      WORKER_RESTART_BASE_MS: "100",
      WORKER_RESTART_MAX_MS: "1000",
    });
    const store = new SqliteStore(config.runtime.dataPath);
    const app = Fastify({ logger: false });
    const metrics = new BotMetrics("local");
    const alerts = new AlertManager(new NullAlertSink(), app.log, 1_000);
    const events = new RecoveringEventSource();
    const supervisor = new LiquidationSupervisor(
      config,
      new FakeReader(),
      events,
      store,
      metrics,
      alerts,
      app.log,
    );

    await supervisor.start();
    expect(store.getBranchState("xlm")?.ready).toBe(false);
    await vi.advanceTimersByTimeAsync(100);

    expect(store.getBranchState("xlm")).toMatchObject({ ready: true, eventLedger: 123n });
    expect(events.latestCalls).toBe(2);
    expect(await metrics.registry.metrics()).toContain("lucent_worker_restarts_total");
    await supervisor.stop();
    await app.close();
    store.close();
  });

  it("keeps the failure classification stable across repeated restart attempts", async () => {
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), "lucent-supervisor-test-"));
    directories.push(directory);
    const config = loadConfig({
      LUCENT_ENV: "testnet",
      LUCENT_RPC_URLS: "https://rpc.example.test",
      LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
      LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
      VIEWER_PUBLIC_KEY: viewer,
      DATA_PATH: join(directory, "state.sqlite"),
      POLL_INTERVAL_MS: "60000",
      WORKER_RESTART_BASE_MS: "100",
      WORKER_RESTART_MAX_MS: "1000",
    });
    const store = new SqliteStore(config.runtime.dataPath);
    const app = Fastify({ logger: false });
    const metrics = new BotMetrics("local");
    const alerts = new AlertManager(new NullAlertSink(), app.log, 1_000);
    const supervisor = new LiquidationSupervisor(
      config,
      new FakeReader(),
      new FailingEventSource(),
      store,
      metrics,
      alerts,
      app.log,
    );

    await supervisor.start();
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(200);

    const metricText = await metrics.registry.metrics();
    expect(metricText).toContain('reason="startup:AggregateError"');
    expect(metricText).not.toContain("startup:AggregateError:AggregateError");
    await supervisor.stop();
    await app.close();
    store.close();
  });
});
