import {
  Account,
  Keypair,
  Networks,
  Operation,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { Registry } from "prom-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isTransientAtomicError } from "../src/redemption/services/atomic-worker.js";
import { RpcRequestMetrics } from "../src/shared/observability/rpc-request-metrics.js";
import {
  isRpcAvailabilityError,
  isRpcQuotaError,
  isRpcThrottleError,
} from "../src/shared/stellar/rpc-failure.js";
import {
  type RpcLimiterOptions,
  RpcLimiterRegistry,
  RpcQueueTimeoutError,
  runWithRpcPriority,
} from "../src/shared/stellar/rpc-limiter.js";
import { RpcPool, submitRpcServer } from "../src/shared/stellar/rpc-pool.js";
import {
  type RpcRequestRecord,
  RpcHttpStatusError,
  createRpcServer,
} from "../src/shared/stellar/rpc-server.js";
import {
  RpcThrottle,
  RpcThrottledError,
  throttleReadinessReason,
} from "../src/shared/stellar/rpc-throttle.js";
import {
  assertResolutionRpcReady,
  getTransactionAcrossRpc,
} from "../src/shared/stellar/transaction-resolution.js";
import { type Reply, ScriptedRpc, http, notFound, ok, pending } from "./scripted-rpc.js";
import { drive, settleIo } from "./virtual-time.js";

let rpc: ScriptedRpc;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  rpc = new ScriptedRpc();
  await rpc.start();
});
afterEach(async () => {
  await rpc.stop();
  vi.useRealTimers();
});

const LIMITS: RpcLimiterOptions = {
  maxConcurrency: 4,
  requestsPerSecond: 5,
  queueTimeoutMs: 15_000,
  executionQueueTimeoutMs: 3_000,
  readRetries: 2,
};

function transport(overrides: Partial<RpcLimiterOptions> = {}, priority?: "execution") {
  const limiters = new RpcLimiterRegistry({ ...LIMITS, ...overrides });
  const throttle = new RpcThrottle({ baseMs: 2_000, random: () => 0.5 });
  const records: RpcRequestRecord[] = [];
  const server = createRpcServer({
    url: rpc.url,
    allowHttp: true,
    timeoutMs: 5_000,
    throttle,
    limiter: limiters.forUrl(rpc.url),
    observer: (record) => records.push(record),
    ...(priority ? { priority } : {}),
  });
  return { server, throttle, limiters, records };
}

function signedTransaction(): Transaction {
  const keypair = Keypair.random();
  const transaction = new TransactionBuilder(new Account(keypair.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "5" }))
    .setTimeout(30)
    .build();
  transaction.sign(keypair);
  return transaction;
}

const rateLimited = (retryAfter: string | null = "1"): Reply =>
  http(429, retryAfter === null ? {} : { "retry-after": retryAfter });

describe("pacing at the transport", () => {
  it("paces a burst of 13 reads to the configured rate instead of sending it at once", async () => {
    const { server } = transport();
    const origin = Date.now();
    await drive(Promise.all(Array.from({ length: 13 }, () => server.getHealth())));
    expect(rpc.received).toHaveLength(13);
    const times = rpc.received.map((entry) => entry.at - origin);
    // 5 requests per second, strict spacing of 200 ms; the loopback adds a few virtual ms.
    for (let index = 1; index < times.length; index += 1) {
      expect((times[index] ?? 0) - (times[index - 1] ?? 0)).toBeGreaterThanOrEqual(190);
    }
    expect(times.at(-1)).toBeGreaterThanOrEqual(12 * 200);
    expect(times.at(-1)).toBeLessThan(12 * 200 + 300);
  });

  it("does not delay a request that has the endpoint to itself", async () => {
    const { server } = transport();
    const origin = Date.now();
    await drive(server.getHealth());
    expect(rpc.received[0]?.at).toBeLessThan(origin + 50);
  });
});

describe("priority at the transport", () => {
  it("lets a submission and a status poll overtake queued monitoring reads", async () => {
    rpc.handler = (request) =>
      request.method === "sendTransaction"
        ? pending("00".repeat(32))
        : request.method === "getTransaction"
          ? notFound()
          : ok();
    // Every client below shares one limiter, as the clients of one pool do.
    const limiters = new RpcLimiterRegistry(LIMITS);
    const limiter = limiters.forUrl(rpc.url);
    const monitor = createRpcServer({ url: rpc.url, allowHttp: true, timeoutMs: 5_000, limiter });
    const acting = createRpcServer({
      url: rpc.url,
      allowHttp: true,
      timeoutMs: 5_000,
      limiter,
      priority: "execution",
    });
    const reads = Array.from({ length: 6 }, () => monitor.getHealth());
    await settleIo();
    const submitted = acting.sendTransaction(signedTransaction());
    // A scope instead of a client default: the status poll of a monitor-default client.
    const polled = runWithRpcPriority("execution", () => monitor.getTransaction("ab".repeat(32)));
    await drive(Promise.all([...reads, submitted, polled]));
    // The first read left at once; the submission and the poll went before the five that waited.
    expect(rpc.methods()).toEqual([
      "getHealth",
      "sendTransaction",
      "getTransaction",
      "getHealth",
      "getHealth",
      "getHealth",
      "getHealth",
      "getHealth",
    ]);
  });

  it("lets an explicit monitor scope lower an execution client's request", async () => {
    const limiter = new RpcLimiterRegistry(LIMITS).forUrl(rpc.url);
    const acting = createRpcServer({
      url: rpc.url,
      allowHttp: true,
      timeoutMs: 5_000,
      limiter,
      priority: "execution",
    });
    const reads = [acting.getHealth(), acting.getHealth()];
    await settleIo();
    const background = runWithRpcPriority("monitor", () => acting.getNetwork());
    const foreground = acting.getHealth();
    rpc.handler = (request) =>
      request.method === "getNetwork"
        ? ok({ friendbotUrl: "", passphrase: Networks.TESTNET, protocolVersion: 25 })
        : ok();
    await drive(Promise.all([...reads, background, foreground]));
    expect(rpc.methods()).toEqual(["getHealth", "getHealth", "getHealth", "getNetwork"]);
  });
});

describe("queue deadline at the transport", () => {
  it("fails a request that cannot start in time with the typed, transient error and sends nothing", async () => {
    // 1 request per second and a 1.5 s deadline: the first two start (0 s, 1 s), the third cannot.
    const { server, records } = transport({ requestsPerSecond: 1, queueTimeoutMs: 1_500 });
    const outcomes = await drive(
      Promise.allSettled([server.getHealth(), server.getHealth(), server.getHealth()]),
    );
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
    ]);
    const rejection = outcomes[2];
    const error = rejection?.status === "rejected" ? rejection.reason : null;
    expect(error).toBeInstanceOf(RpcQueueTimeoutError);
    expect(error).toMatchObject({ priority: "monitor", waitedMs: 1_500 });
    expect(rpc.received).toHaveLength(2);
    expect(records.map((record) => record.outcome)).toEqual(["ok", "ok", "queue_timeout"]);
    // Retryable for the atomic worker, and an availability failure for the pool.
    expect(isTransientAtomicError(error)).toBe(true);
    expect(isRpcAvailabilityError(error)).toBe(true);
    expect(isRpcAvailabilityError(new AggregateError([error, error]))).toBe(true);
    expect(isRpcThrottleError(error)).toBe(false);
    expect(String(error)).not.toContain(rpc.url);
  });

  it("never sends a submission that could not start in time", async () => {
    const { server } = transport({ requestsPerSecond: 1, executionQueueTimeoutMs: 400 });
    rpc.handler = () => pending("00".repeat(32));
    // The only token goes to a read; the submission would have to wait a second.
    const read = server.getHealth();
    await settleIo();
    const outcome = await drive(
      runWithRpcPriority("execution", () => server.sendTransaction(signedTransaction())).then(
        () => "sent",
        (error: unknown) => error,
      ),
    );
    await drive(read);
    expect(outcome).toBeInstanceOf(RpcQueueTimeoutError);
    expect(outcome).toMatchObject({ priority: "execution", waitedMs: 400 });
    expect(rpc.count("sendTransaction")).toBe(0);
  });

  it("gives an execution request a shorter deadline than a monitoring read", async () => {
    const { server } = transport({
      maxConcurrency: 1,
      requestsPerSecond: 0,
      executionQueueTimeoutMs: 500,
    });
    let release: (reply: Reply) => void = () => undefined;
    rpc.handler = (request) =>
      request.nth === 1 ? new Promise<Reply>((resolve) => (release = resolve)) : ok();
    const holding = server.getHealth();
    await settleIo();
    const waiting = runWithRpcPriority("execution", () => server.getHealth()).then(
      () => "sent",
      (error: unknown) => error,
    );
    const patient = server.getHealth();
    await vi.advanceTimersByTimeAsync(600);
    await expect(waiting).resolves.toMatchObject({ name: "RpcQueueTimeoutError", waitedMs: 500 });
    release(ok());
    await drive(Promise.all([holding, patient]));
    expect(rpc.received).toHaveLength(2);
  });

  it("makes a pool try the next endpoint without opening the circuit on the congested one", async () => {
    const other = new ScriptedRpc();
    await other.start();
    try {
      const limiters = new RpcLimiterRegistry({
        ...LIMITS,
        maxConcurrency: 1,
        requestsPerSecond: 0,
        queueTimeoutMs: 200,
      });
      const pool = new RpcPool([rpc.url, other.url], {}, { limiters, requestTimeoutMs: 5_000 });
      let release: (reply: Reply) => void = () => undefined;
      rpc.handler = (request) =>
        request.nth === 1 ? new Promise<Reply>((resolve) => (release = resolve)) : ok();
      // Fill the first endpoint's only slot, then ask the pool: it queues, times out, fails over.
      const first = pool.withEndpoint("hold", (endpoint) => endpoint.server.getHealth());
      await settleIo();
      const served = await drive(
        pool.withEndpoint("read", async (endpoint) => {
          await endpoint.server.getHealth();
          return endpoint.url;
        }),
      );
      expect(served).toBe(other.url);
      release(ok());
      await drive(first);
      const statuses = pool.statuses();
      expect(statuses.map((status) => status.healthy)).toEqual([true, true]);
      expect(statuses.map((status) => status.cooldownUntil)).toEqual([null, null]);
    } finally {
      await other.stop();
    }
  });
});

describe("rate-limit answers", () => {
  it("never repeats a submission and surfaces its 429 to the gate", async () => {
    const { server, throttle, limiters } = transport();
    rpc.handler = () => rateLimited("1");
    const error = await drive(
      server.sendTransaction(signedTransaction()).then(
        () => null,
        (failure: unknown) => failure,
      ),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(error).toBeInstanceOf(RpcHttpStatusError);
    expect(rpc.count("sendTransaction")).toBe(1);
    expect(throttle.status().state).toBe("rate_limited");
    // The limiter slowed down all the same.
    expect(limiters.statuses()[0]?.effectiveRate).toBe(2.5);
  });

  it("repeats a read that was rate limited once, after the indicated delay, and the gate stays open", async () => {
    const { server, throttle, limiters, records } = transport();
    rpc.handler = (request) => (request.nth <= 2 ? rateLimited("1") : ok());
    const origin = Date.now();
    await expect(drive(server.getHealth())).resolves.toMatchObject({ status: "healthy" });
    expect(rpc.count("getHealth")).toBe(3);
    const times = rpc.received.map((entry) => entry.at - origin);
    expect((times[1] ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(1_000);
    expect((times[2] ?? 0) - (times[1] ?? 0)).toBeGreaterThanOrEqual(1_000);
    expect(throttle.status().state).toBe("ok");
    expect(records.map((record) => record.outcome)).toEqual(["http_429", "http_429", "ok"]);
    // Two overloads in a row halved the rate twice (5 to 2.5 to 1.25).
    expect(limiters.statuses()[0]?.effectiveRate).toBe(1.25);
  });

  it("repeats an idempotent read a bounded number of times and then surfaces the 429 and closes the gate", async () => {
    const { server, throttle } = transport();
    rpc.handler = () => rateLimited("1");
    const error = await drive(
      server.getHealth().then(
        () => null,
        (failure: unknown) => failure,
      ),
    );
    expect(error).toBeInstanceOf(RpcHttpStatusError);
    expect(error).toMatchObject({ response: { status: 429 } });
    expect(rpc.count("getHealth")).toBe(3);
    expect(throttle.status()).toMatchObject({ state: "rate_limited", consecutive: 1 });
  });

  it("repeats a read at once when Retry-After is zero", async () => {
    const { server } = transport({ readRetries: 1 });
    rpc.handler = (request) => (request.nth === 1 ? rateLimited("0") : ok());
    const health = await drive(server.getHealth());
    expect(health.status).toBe("healthy");
    expect(rpc.count("getHealth")).toBe(2);
  });

  it("does not repeat when the retry budget is zero", async () => {
    const { server, throttle } = transport({ readRetries: 0 });
    rpc.handler = () => rateLimited("1");
    await drive(server.getHealth().catch(() => undefined));
    expect(rpc.count("getHealth")).toBe(1);
    expect(throttle.status().state).toBe("rate_limited");
  });

  it("does not wait out a Retry-After longer than the retry ceiling, and the gate honours it", async () => {
    const { server, throttle } = transport();
    rpc.handler = () => rateLimited("30");
    await drive(server.getHealth().catch(() => undefined));
    expect(rpc.count("getHealth")).toBe(1);
    const status = throttle.status();
    expect(status.state).toBe("rate_limited");
    expect(Date.parse(status.retryAt ?? "") - Date.now()).toBeGreaterThanOrEqual(29_000);
  });

  it("surfaces the 429 of a retry that cannot start before the request's deadline", async () => {
    // The first answer asks for a 4 s wait; the monitor deadline is 3 s, so it cannot be repeated.
    const { server, throttle } = transport({ queueTimeoutMs: 3_000 });
    rpc.handler = () => rateLimited("4");
    const error = await drive(server.getHealth().catch((failure: unknown) => failure));
    expect(error).toBeInstanceOf(RpcHttpStatusError);
    expect(rpc.count("getHealth")).toBe(1);
    expect(throttle.status().state).toBe("rate_limited");
  });

  it("ends a retry that the other traffic delayed past its deadline as the 429 it was", async () => {
    const { server, throttle } = transport({ queueTimeoutMs: 2_500, requestsPerSecond: 1 });
    // The request is answered 429 at once; its retry fits (1 s) but a second 429 holds all starts.
    rpc.handler = (request) => (request.nth === 1 ? rateLimited("1") : rateLimited("5"));
    const error = await drive(server.getHealth().catch((failure: unknown) => failure));
    expect(error).toBeInstanceOf(RpcHttpStatusError);
    expect(throttle.status().state).toBe("rate_limited");
  });

  it("keeps quota exhaustion exactly as it was: never repeated, closes the gate, readiness says so", async () => {
    const limiters = new RpcLimiterRegistry(LIMITS);
    const pool = new RpcPool([rpc.url], {}, { limiters, requestTimeoutMs: 5_000 });
    rpc.handler = () => http(429, {}, "monthly quota exceeded for this plan");
    const error = await drive(
      pool
        .withEndpoint("read", (endpoint) => endpoint.server.getHealth())
        .catch((failure: unknown) => failure),
    );
    expect(rpc.count("getHealth")).toBe(1);
    expect(isRpcQuotaError(error)).toBe(true);
    expect(pool.statuses()[0]?.throttle?.state).toBe("quota_exhausted");
    expect(throttleReadinessReason(pool.statuses())).toBe("rpc quota exhausted");
    // And a later read is refused locally, sending nothing.
    const refused = await drive(
      pool
        .withEndpoint("read", (endpoint) => endpoint.server.getHealth())
        .catch((failure: unknown) => failure),
    );
    expect(isRpcQuotaError(refused)).toBe(true);
    expect(rpc.count("getHealth")).toBe(1);
    // A quota answer is not a rate to adapt to.
    expect(limiters.statuses()[0]?.effectiveRate).toBe(5);
  });

  it("reports a plain rate limit as rate limited, not as quota", async () => {
    const limiters = new RpcLimiterRegistry({ ...LIMITS, readRetries: 0 });
    const pool = new RpcPool([rpc.url], {}, { limiters, requestTimeoutMs: 5_000 });
    rpc.handler = () => rateLimited("1");
    await drive(
      pool.withEndpoint("read", (endpoint) => endpoint.server.getHealth()).catch(() => 0),
    );
    expect(throttleReadinessReason(pool.statuses())).toBe("rpc rate limited (backing off)");
  });
});

describe("the 429 gate keeps its tickets", () => {
  it("is not reopened by an older request's success after a newer 429 closed it", async () => {
    const { server, throttle } = transport({ readRetries: 0, requestsPerSecond: 0 });
    const held: Array<(reply: Reply) => void> = [];
    rpc.handler = () => new Promise<Reply>((resolve) => held.push(resolve));
    const older = server.getHealth();
    const newer = server.getHealth();
    await settleIo(8);
    expect(held).toHaveLength(2);
    // The newer request is answered 429 first; the older one succeeds afterwards.
    held[1]?.(rateLimited("2"));
    await expect(drive(newer)).rejects.toBeInstanceOf(RpcHttpStatusError);
    held[0]?.(ok());
    await drive(older);
    expect(throttle.status().state).toBe("rate_limited");
    // Only the recovery probe reopens it: wait out the back-off and send one.
    await vi.advanceTimersByTimeAsync(5_000);
    rpc.handler = () => ok();
    await drive(server.getHealth());
    expect(throttle.status().state).toBe("ok");
  });

  it("leaves the gate open for a 429 it absorbs, and refuses the retry locally when another request closed it meanwhile", async () => {
    const { server, throttle } = transport({ readRetries: 1 });
    rpc.handler = () => rateLimited("1");
    // A read is answered 429 and waits to repeat; before it does, a submission's 429 closes the gate.
    const read = server.getHealth().then(
      () => "answered",
      (failure: unknown) => failure,
    );
    await settleIo(8);
    expect(throttle.status().state).toBe("ok");
    // The submission is acting, so it goes first when the limiter reopens, ahead of the read's repeat.
    const submission = runWithRpcPriority("execution", () =>
      server.sendTransaction(signedTransaction()),
    ).catch(() => "refused");
    await drive(Promise.all([read, submission]));
    expect(throttle.status().state).toBe("rate_limited");
    // The read's repeat found the gate closed and never left: one getHealth reached the provider.
    expect(await read).toBeInstanceOf(RpcThrottledError);
    expect(rpc.count("getHealth")).toBe(1);
    expect(rpc.count("sendTransaction")).toBe(1);
  });

  it("does not absorb the recovery probe's 429: it lengthens the back-off", async () => {
    const { server, throttle } = transport({ readRetries: 2 });
    rpc.handler = () => rateLimited("1");
    // Close the gate with a submission, then let its delay pass so the next read is the probe.
    await drive(server.sendTransaction(signedTransaction()).catch(() => undefined));
    expect(throttle.status().consecutive).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    const before = rpc.count("getHealth");
    await drive(server.getHealth().catch(() => undefined));
    expect(rpc.count("getHealth") - before).toBe(1);
    expect(throttle.status().consecutive).toBe(2);
  });

  it("refuses queued requests locally once the gate is closed, without sending or spending tokens", async () => {
    const { server, throttle, limiters } = transport({ readRetries: 0, maxConcurrency: 1 });
    let release: (reply: Reply) => void = () => undefined;
    rpc.handler = (request) =>
      request.nth === 1 ? new Promise<Reply>((resolve) => (release = resolve)) : ok();
    const first = server.getHealth().catch((failure: unknown) => failure);
    await settleIo();
    const queued = Array.from({ length: 4 }, () => server.getHealth().catch((e: unknown) => e));
    await settleIo();
    expect(limiters.statuses()[0]?.queueDepth).toBe(4);
    release(rateLimited("1"));
    const results = await drive(Promise.all([first, ...queued]));
    expect(results[0]).toBeInstanceOf(RpcHttpStatusError);
    for (const refused of results.slice(1)) expect(refused).toBeInstanceOf(RpcThrottledError);
    expect(rpc.count("getHealth")).toBe(1);
    expect(throttle.status().state).toBe("rate_limited");
    expect(limiters.statuses()[0]).toMatchObject({ queueDepth: 0, inFlight: 0 });
  });
});

describe("adaptation at the transport", () => {
  it("halves the rate on a 429 and recovers it step by step on later successes", async () => {
    const { server, limiters } = transport({ requestsPerSecond: 10, readRetries: 1 });
    rpc.handler = (request) => (request.nth === 1 ? rateLimited("1") : ok());
    await drive(server.getHealth());
    expect(limiters.statuses()[0]?.effectiveRate).toBe(5);
    // Inside the hold nothing recovers; after it each success adds half a request per second.
    await vi.advanceTimersByTimeAsync(6_000);
    const rates: number[] = [];
    for (let index = 0; index < 10; index += 1) {
      await drive(server.getHealth());
      rates.push(limiters.statuses()[0]?.effectiveRate ?? 0);
    }
    expect(rates[0]).toBe(5.5);
    expect(rates.at(-1)).toBe(10);
    expect(rates).toEqual([...rates].sort((a, b) => a - b));
  });

  it("starts requests at the lowered rate after a 429, not at the configured one", async () => {
    const { server } = transport({ requestsPerSecond: 10, readRetries: 1, maxConcurrency: 8 });
    rpc.handler = (request) => (request.nth === 1 ? rateLimited("1") : ok());
    await drive(server.getHealth());
    const origin = Date.now();
    const before = rpc.received.length;
    await drive(Promise.all(Array.from({ length: 6 }, () => server.getHealth())));
    const times = rpc.received.slice(before).map((entry) => entry.at - origin);
    // 5 requests per second now, so six starts span 5 * 200 ms, not 5 * 100 ms.
    expect((times.at(-1) ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(950);
  });
});

describe("one limiter per endpoint", () => {
  it("is shared by the pool's reads, its executor clients and a submit pool of the same URL", async () => {
    const limiters = new RpcLimiterRegistry(LIMITS);
    const readPool = new RpcPool([rpc.url], {}, { limiters, requestTimeoutMs: 5_000 });
    const submitPool = new RpcPool([rpc.url], {}, { limiters, requestTimeoutMs: 5_000 });
    const executor = submitRpcServer(submitPool, {
      url: rpc.url,
      allowHttp: true,
      timeoutMs: 5_000,
    });
    expect(executor).toBe(submitPool.executionServerFor(rpc.url));
    expect(executor).not.toBe(submitPool.serverFor(rpc.url));
    expect(limiters.statuses()).toHaveLength(1);
    const origin = Date.now();
    await drive(
      Promise.all([
        ...Array.from({ length: 4 }, () => readPool.serverFor(rpc.url).getHealth()),
        ...Array.from({ length: 3 }, () => executor.getHealth()),
        ...Array.from({ length: 3 }, () => submitPool.serverFor(rpc.url).getHealth()),
      ]),
    );
    const times = rpc.received.map((entry) => entry.at - origin);
    expect(times).toHaveLength(10);
    // Ten requests from three clients left as one stream of five a second, not as three.
    for (let index = 1; index < times.length; index += 1) {
      expect((times[index] ?? 0) - (times[index - 1] ?? 0)).toBeGreaterThanOrEqual(190);
    }
  });

  it("gives separate endpoints separate budgets", async () => {
    const other = new ScriptedRpc();
    await other.start();
    try {
      const limiters = new RpcLimiterRegistry(LIMITS);
      const pool = new RpcPool([rpc.url, other.url], {}, { limiters, requestTimeoutMs: 5_000 });
      const origin = Date.now();
      await drive(
        Promise.all([
          ...Array.from({ length: 3 }, () => pool.serverFor(rpc.url).getHealth()),
          ...Array.from({ length: 3 }, () => pool.serverFor(other.url).getHealth()),
        ]),
      );
      expect(limiters.statuses()).toHaveLength(2);
      const first = rpc.received.map((entry) => entry.at - origin);
      const second = other.received.map((entry) => entry.at - origin);
      // Each endpoint paced on its own: both finished within the same 400 ms.
      expect(first.at(-1)).toBeLessThan(450);
      expect(second.at(-1)).toBeLessThan(450);
    } finally {
      await other.stop();
    }
  });

  it("leaves a pool without a limiter registry unpaced", async () => {
    const pool = new RpcPool([rpc.url], {}, { requestTimeoutMs: 5_000 });
    const origin = Date.now();
    await drive(Promise.all(Array.from({ length: 13 }, () => pool.serverFor(rpc.url).getHealth())));
    expect(Math.max(...rpc.received.map((entry) => entry.at - origin))).toBeLessThan(100);
  });
});

describe("resolution reads", () => {
  it("queue ahead of monitoring reads: the status lookup and the readiness probe of a submitted transaction", async () => {
    const limiters = new RpcLimiterRegistry(LIMITS);
    const pool = new RpcPool([rpc.url], {}, { limiters, requestTimeoutMs: 5_000 });
    rpc.handler = (request) =>
      request.method === "getTransaction"
        ? notFound()
        : request.method === "getNetwork"
          ? ok({ passphrase: Networks.TESTNET, protocolVersion: 25 })
          : ok();
    const server = pool.serverFor(rpc.url);
    const reads = Array.from({ length: 4 }, () => server.getNetwork());
    await settleIo();
    const lookup = getTransactionAcrossRpc(pool, "ab".repeat(32), 1);
    const ready = assertResolutionRpcReady(pool, 1);
    await drive(Promise.all([...reads, lookup, ready]));
    expect(rpc.methods()).toEqual([
      "getNetwork",
      "getTransaction",
      "getHealth",
      "getNetwork",
      "getNetwork",
      "getNetwork",
    ]);
  });
});

describe("limiter metrics", () => {
  it("publishes queue depth, wait time, effective rate and rejections without any URL", async () => {
    const registry = new Registry();
    const metrics = new RpcRequestMetrics(registry, "liquidation", "lucent_rpc");
    const limiters = new RpcLimiterRegistry(
      { ...LIMITS, requestsPerSecond: 1, queueTimeoutMs: 2_500, readRetries: 1 },
      metrics.limiterObserver(),
    );
    metrics.observeLimiters(limiters);
    const server = createRpcServer({
      url: rpc.url,
      allowHttp: true,
      timeoutMs: 5_000,
      limiter: limiters.forUrl(rpc.url),
      observer: metrics.observer("read"),
    });
    rpc.handler = (request) => (request.nth === 1 ? rateLimited("0") : ok());
    const outcomes = await drive(
      Promise.allSettled([server.getHealth(), server.getHealth(), server.getHealth()]),
    );
    // The first read is answered 429 and repeats at the halved rate, 2 s later; the other two cannot
    // start within 2.5 s.
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      "fulfilled",
      "rejected",
      "rejected",
    ]);
    const text = await registry.metrics();
    expect(text).toMatch(/lucent_rpc_limiter_queue_depth\{service="liquidation",endpoint="fp=/);
    expect(text).toMatch(
      /lucent_rpc_limiter_effective_rate\{service="liquidation",endpoint="fp=.*\} 0.5/,
    );
    expect(text).toMatch(
      /lucent_rpc_limiter_rejected_total\{service="liquidation",priority="monitor"\} 2/,
    );
    expect(text).toMatch(
      /lucent_rpc_limiter_wait_seconds_count\{service="liquidation",priority="monitor"\} [1-9]/,
    );
    expect(text).toMatch(/lucent_rpc_requests_total\{.*outcome="queue_timeout"\} 2/);
    expect(text).not.toContain(rpc.url);
    expect(text).not.toContain("scripted-key");
    expect(text).not.toContain("127.0.0.1:" + new URL(rpc.url).port + "/");
  });
});
