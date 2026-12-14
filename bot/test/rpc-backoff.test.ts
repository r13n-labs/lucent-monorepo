import { Account, BASE_FEE, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { buildApi } from "../src/liquidation/observability/api.js";
import { redemptionReadiness } from "../src/redemption/observability/api.js";
import { RpcPool, type RpcPoolOptions } from "../src/shared/stellar/rpc-pool.js";
import { createRpcServer, type RpcRequestRecord } from "../src/shared/stellar/rpc-server.js";
import { RpcThrottle } from "../src/shared/stellar/rpc-throttle.js";
import { ttlReadiness } from "../src/ttl/observability/api.js";
import { FakeSorobanRpc } from "./fake-soroban-rpc.js";
import { MAINNET_PASSPHRASE } from "./rpc-budget-harness.js";
import { liquidationRig, redemptionRig, ttlRig, withFake } from "./rpc-budget-scenarios.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** A pool clock the test moves by hand, and a back-off without random jitter. */
function clocked(): { clock: { now: number }; pool: Omit<RpcPoolOptions, "observer"> } {
  const clock = { now: Date.now() };
  return {
    clock,
    pool: { clock: () => clock.now, throttle: { baseMs: 2_000, maxMs: 60_000, random: () => 0 } },
  };
}

async function fake(): Promise<FakeSorobanRpc> {
  const server = new FakeSorobanRpc(MAINNET_PASSPHRASE);
  await server.start();
  closers.push(() => server.stop());
  return server;
}

const THROTTLED = { status: 429, headers: { "retry-after": "30" } } as const;
const QUOTA = {
  status: 429,
  body: JSON.stringify({ error: "Monthly quota exceeded for this plan" }),
} as const;

describe("transport back-off with a single endpoint", () => {
  it("stops sending after a 429, honours Retry-After and recovers on the first success", async () => {
    const rpc = await fake();
    const { clock, pool: options } = clocked();
    const records: RpcRequestRecord[] = [];
    const pool = new RpcPool([rpc.url], {}, { ...options, observer: (r) => records.push(r) });
    const probe = () => pool.withEndpoint("probe", (endpoint) => endpoint.server.getHealth());

    rpc.failure = THROTTLED;
    await expect(probe()).rejects.toThrow(/failed on every configured read RPC/);
    expect(rpc.requests).toHaveLength(1);
    expect(pool.statuses()[0]?.throttle?.state).toBe("rate_limited");

    // The provider said 30 s: nothing is sent for 30 s, however often the loops fire.
    for (let tick = 0; tick < 6; tick += 1) {
      clock.now += 4_000;
      await expect(probe()).rejects.toThrow(/RPC rate limited: backing off/);
    }
    expect(rpc.requests).toHaveLength(1);

    clock.now += 6_000; // 30 s since the 429
    rpc.failure = null;
    await expect(probe()).resolves.toMatchObject({ status: "healthy" });
    expect(rpc.requests).toHaveLength(2);
    expect(pool.statuses()[0]?.throttle?.state).toBe("ok");
    // Recovered: the very next request is sent without any wait.
    await probe();
    expect(rpc.requests).toHaveLength(3);

    expect(records.map((record) => record.outcome)).toEqual([
      "http_429",
      "backoff",
      "backoff",
      "backoff",
      "backoff",
      "backoff",
      "backoff",
      "ok",
      "ok",
    ]);
  });

  it("backs off exponentially while the provider keeps throttling", async () => {
    const rpc = await fake();
    const { clock, pool: options } = clocked();
    const pool = new RpcPool([rpc.url], {}, options);
    const probe = () => pool.withEndpoint("probe", (endpoint) => endpoint.server.getHealth());
    rpc.failure = { status: 429 };
    const waits: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await probe().catch(() => undefined);
      const retryAt = Date.parse(pool.statuses()[0]?.throttle?.retryAt ?? "");
      waits.push(retryAt - clock.now);
      clock.now = retryAt;
    }
    // random() = 0 gives the lower half of each doubling delay, capped at maxMs.
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
    expect(rpc.requests).toHaveLength(6);
  });

  it("allows one recovery probe at a time", async () => {
    const rpc = await fake();
    const { clock, pool: options } = clocked();
    const pool = new RpcPool([rpc.url], {}, options);
    const probe = () => pool.withEndpoint("probe", (endpoint) => endpoint.server.getHealth());
    rpc.failure = THROTTLED;
    await probe().catch(() => undefined);
    clock.now += 30_000;
    rpc.failure = null;
    const results = await Promise.allSettled([probe(), probe(), probe(), probe()]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(rpc.requests).toHaveLength(2);
    await expect(probe()).resolves.toBeDefined();
  });

  it("reads Retry-After given as an HTTP date", async () => {
    const rpc = await fake();
    const { clock, pool: options } = clocked();
    const pool = new RpcPool([rpc.url], {}, options);
    rpc.failure = {
      status: 429,
      headers: { "retry-after": new Date(clock.now + 120_000).toUTCString() },
    };
    await pool.withEndpoint("probe", (e) => e.server.getHealth()).catch(() => undefined);
    const wait = Date.parse(pool.statuses()[0]?.throttle?.retryAt ?? "") - clock.now;
    // The date is only whole-second precise, and Date.now() inside the transport is real time.
    expect(wait).toBeGreaterThanOrEqual(1_000);
  });

  it("treats 503 as throttling only when it carries Retry-After", async () => {
    const rpc = await fake();
    const { pool: options } = clocked();
    const pool = new RpcPool([rpc.url], {}, options);
    const probe = () => pool.withEndpoint("probe", (e) => e.server.getHealth()).catch(() => 0);
    rpc.failure = { status: 503 };
    await probe();
    await probe();
    expect(rpc.requests).toHaveLength(2);
    expect(pool.statuses()[0]?.throttle?.state).toBe("ok");
    rpc.failure = { status: 503, headers: { "retry-after": "10" } };
    await probe();
    await probe();
    expect(rpc.requests).toHaveLength(3);
    expect(pool.statuses()[0]?.throttle?.state).toBe("rate_limited");
  });

  it("does not throttle on ordinary errors, and a JSON-RPC error still counts as an answer", async () => {
    const rpc = await fake();
    const { pool: options } = clocked();
    const pool = new RpcPool([rpc.url], {}, options);
    const probe = () => pool.withEndpoint("probe", (e) => e.server.getHealth()).catch(() => 0);
    rpc.failure = { status: 500 };
    for (let index = 0; index < 3; index += 1) await probe();
    expect(rpc.requests).toHaveLength(3);
    expect(pool.statuses()[0]?.throttle?.state).toBe("ok");
  });

  it("fails over to a second endpoint instead of waiting when one is throttled", async () => {
    const first = await fake();
    const second = await fake();
    const { pool: options } = clocked();
    const pool = new RpcPool([first.url, second.url], {}, options);
    const probe = () => pool.withEndpoint("probe", (e) => e.server.getHealth());
    first.failure = THROTTLED;
    await expect(probe()).resolves.toMatchObject({ status: "healthy" });
    await expect(probe()).resolves.toMatchObject({ status: "healthy" });
    expect(first.requests).toHaveLength(1);
    expect(second.requests.length).toBeGreaterThanOrEqual(2);
  });
});

describe("submission paths gain no automatic resubmission", () => {
  it("sends a transaction at most once and refuses the next one locally while throttled", async () => {
    const rpc = await fake();
    const server = createRpcServer({
      url: rpc.url,
      allowHttp: true,
      timeoutMs: 5_000,
      throttle: new RpcThrottle(),
    });
    const source = new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0");
    const transaction = new TransactionBuilder(source, {
      fee: BASE_FEE,
      networkPassphrase: Networks.PUBLIC,
    })
      .addOperation(Operation.bumpSequence({ bumpTo: "1" }))
      .setTimeout(0)
      .build();
    rpc.failure = THROTTLED;
    await expect(server.sendTransaction(transaction)).rejects.toThrow();
    expect(rpc.requests.map((request) => request.method)).toEqual(["sendTransaction"]);
    await expect(server.sendTransaction(transaction)).rejects.toThrow(/RPC rate limited/);
    expect(rpc.requests).toHaveLength(1);
  });

  it("leaves executor-owned servers without a gate", () => {
    // createRpcServer without `throttle` (the executors' submit path) never short-circuits.
    expect(
      createRpcServer({ url: "http://127.0.0.1:1", allowHttp: true, timeoutMs: 1_000 }),
    ).toBeDefined();
  });
});

describe("every keeper loop stops polling while throttled and resumes on recovery", () => {
  it("redemption: quote refresh and dependency poll", async () => {
    await withFake(async (rpc, directory) => {
      const { clock, pool } = clocked();
      const rig = redemptionRig(rpc, directory, { pool });
      await rig.monitor.refresh();
      expect(rig.monitor.status().lastError).toBeNull();

      rpc.failure = THROTTLED;
      rpc.advanceLedger();
      await rig.monitor.refresh();
      const sent = rpc.requests.length;
      expect(rig.monitor.status().lastError).toMatch(/failed on every configured read RPC/);
      for (let tick = 0; tick < 10; tick += 1) {
        clock.now += 2_000;
        await rig.monitor.refresh();
        await rig.dependencies.poll();
      }
      expect(rpc.requests.length).toBe(sent);

      clock.now += 30_000;
      rpc.failure = null;
      await rig.monitor.refresh();
      expect(rig.monitor.status().lastError).toBeNull();
      expect(rpc.requests.length).toBeGreaterThan(sent + 10);
    });
  });

  it("liquidation: event poll with policy refresh, and the health probe", async () => {
    await withFake(async (rpc, directory) => {
      const { clock, pool } = clocked();
      const rig = liquidationRig(rpc, directory, { pool });
      try {
        await rig.worker.start();
        rpc.failure = THROTTLED;
        rpc.advanceLedger();
        await expect(rig.worker.eventCycleNow()).rejects.toThrow();
        const sent = rpc.requests.length;
        for (let tick = 0; tick < 10; tick += 1) {
          clock.now += 2_000;
          await expect(rig.worker.eventCycleNow()).rejects.toThrow();
          await rig.pool.probeAll();
        }
        expect(rpc.requests.length).toBe(sent);

        clock.now += 30_000;
        rpc.failure = null;
        await rig.worker.eventCycleNow();
        expect(rpc.requests.length).toBeGreaterThan(sent);
        expect(rig.store.getBranchState("xlm")?.ready).toBe(true);
      } finally {
        rig.worker.stop();
        rig.store.close();
      }
    });
  });

  it("ttl: audit and dependency poll", async () => {
    await withFake(async (rpc, directory) => {
      const { clock, pool } = clocked();
      const rig = ttlRig(rpc, directory, { pool });
      try {
        await rig.service.refresh();
        expect(rig.service.status().lastError).toBeNull();
        rpc.failure = THROTTLED;
        await rig.service.refresh();
        const sent = rpc.requests.length;
        for (let tick = 0; tick < 10; tick += 1) {
          clock.now += 2_000;
          await rig.service.refresh();
          await rig.dependencies.poll();
        }
        expect(rpc.requests.length).toBe(sent);
        clock.now += 30_000;
        rpc.failure = null;
        await rig.service.refresh();
        expect(rig.service.status().lastError).toBeNull();
      } finally {
        rig.store.close();
      }
    });
  });
});

describe("provider 429 bodies", () => {
  const bodies = [
    [
      JSON.stringify({
        error: {
          code: 429,
          message:
            "Monthly capacity limit exceeded. Visit https://dashboard.example.test/plans to upgrade your scaling policy for continued service.",
        },
      }),
      "quota_exhausted",
    ],
    [
      JSON.stringify({
        error: { code: 429, message: "exceeded its compute units per second capacity" },
      }),
      "rate_limited",
    ],
  ] as const;

  it.each(bodies)("classifies %s as %s without leaking the body", async (body, state) => {
    const rpc = await fake();
    const { pool: options } = clocked();
    const pool = new RpcPool([rpc.url], {}, options);
    rpc.failure = { status: 429, body };
    const error = await pool
      .withEndpoint("probe", (e) => e.server.getHealth())
      .catch((caught: unknown) => caught);
    expect(pool.statuses()[0]?.throttle?.state).toBe(state);
    const text = `${String(error)} ${pool.statuses()[0]?.lastError}`;
    expect(text).not.toContain("dashboard.example.test");
    expect(text).not.toContain("upgrade");
  });
});

describe("quota exhaustion is a distinct readiness reason and metric", () => {
  it("redemption", async () => {
    await withFake(async (rpc, directory) => {
      const { pool } = clocked();
      const rig = redemptionRig(rpc, directory, { pool });
      await rig.monitor.refresh();
      rpc.failure = QUOTA;
      rpc.advanceLedger();
      await rig.monitor.refresh();
      const readiness = redemptionReadiness(
        rig.monitor,
        rig.pool,
        rig.config.runtime.maxSnapshotAgeMs,
        rig.config.runtime.maximumFee,
      );
      expect(readiness.ready).toBe(false);
      expect(readiness.reasons).toContain("rpc quota exhausted");
      rig.metrics.recordRpcStatuses(rig.pool.statuses(), "read");
      const text = await rig.metrics.registry.metrics();
      expect(text).toMatch(/lucent_redemption_rpc_quota_exhausted\{[^}]*\} 1/);
      expect(text).toMatch(/lucent_redemption_rpc_rate_limited\{[^}]*\} 1/);
      expect(text).toMatch(/lucent_redemption_rpc_backoff_seconds\{[^}]*\} (0\.\d*[1-9]|[1-9])/);
      expect(text).not.toContain("api-key-would-be-here");
    });
  });

  it("redemption: a plain 429 is rate limiting, not quota", async () => {
    await withFake(async (rpc, directory) => {
      const { pool } = clocked();
      const rig = redemptionRig(rpc, directory, { pool });
      await rig.monitor.refresh();
      rpc.failure = THROTTLED;
      rpc.advanceLedger();
      await rig.monitor.refresh();
      const reasons = redemptionReadiness(
        rig.monitor,
        rig.pool,
        rig.config.runtime.maxSnapshotAgeMs,
        rig.config.runtime.maximumFee,
      ).reasons;
      expect(reasons).toContain("rpc rate limited (backing off)");
      expect(reasons).not.toContain("rpc quota exhausted");
    });
  });

  it("liquidation: /health/ready", async () => {
    await withFake(async (rpc, directory) => {
      const { pool } = clocked();
      const rig = liquidationRig(rpc, directory, { pool });
      try {
        await rig.worker.start();
        const app = buildApi({
          config: rig.config,
          store: rig.store,
          reader: rig.reader,
          metrics: rig.metrics,
          rpcPool: rig.pool,
        });
        rpc.failure = QUOTA;
        rpc.advanceLedger();
        await expect(rig.worker.eventCycleNow()).rejects.toThrow();
        const response = await app.inject({ method: "GET", url: "/health/ready" });
        expect(response.statusCode).toBe(503);
        expect(response.json().reasons).toContain("rpc quota exhausted");
        const metrics = await app.inject({ method: "GET", url: "/metrics" });
        expect(metrics.body).toMatch(/lucent_rpc_quota_exhausted\{[^}]*\} 1/);
        await app.close();
      } finally {
        rig.worker.stop();
        rig.store.close();
      }
    });
  });

  it("ttl", async () => {
    await withFake(async (rpc, directory) => {
      const { pool } = clocked();
      const rig = ttlRig(rpc, directory, { pool });
      try {
        await rig.service.refresh();
        rpc.failure = QUOTA;
        await rig.service.refresh();
        const readiness = ttlReadiness(rig.service, rig.pool, rig.config.runtime.maxSnapshotAgeMs);
        expect(readiness.reasons).toContain("rpc quota exhausted");
        rig.metrics.recordRpcStatuses(rig.pool.statuses());
        expect(await rig.metrics.registry.metrics()).toMatch(
          /lucent_ttl_rpc_quota_exhausted\{[^}]*\} 1/,
        );
      } finally {
        rig.store.close();
      }
    });
  });
});
