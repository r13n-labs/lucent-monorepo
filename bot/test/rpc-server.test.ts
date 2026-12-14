import { Contract, rpc } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { isTransientAtomicError } from "../src/redemption/services/atomic-worker.js";
import { RpcPool } from "../src/shared/stellar/rpc-pool.js";
import { RpcTransportError, createRpcServer } from "../src/shared/stellar/rpc-server.js";
import {
  RpcUnavailableError,
  assertResolutionRpcReady,
} from "../src/shared/stellar/transaction-resolution.js";
import { type RpcFault, startFaultServer } from "./rpc-fault-server.js";

const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function endpoint(fault: RpcFault) {
  const server = await startFaultServer(fault);
  closers.push(server.close);
  return server;
}

async function failureOf(fault: RpcFault, timeoutMs = 300): Promise<unknown> {
  const fixture = await endpoint(fault);
  const server = createRpcServer({ url: fixture.url, allowHttp: true, timeoutMs });
  return server.getHealth().then(
    () => {
      throw new Error("expected the request to fail");
    },
    (error: unknown) => error,
  );
}

describe("RPC transport boundary (real SDK rpc.Server, local HTTP server)", () => {
  it("returns a healthy response unchanged", async () => {
    const fixture = await endpoint("healthy");
    const server = createRpcServer({ url: fixture.url, allowHttp: true, timeoutMs: 1_000 });
    await expect(server.getHealth()).resolves.toMatchObject({ status: "healthy" });
  });

  it("turns a body that stalls after the headers into a timeout transport error", async () => {
    const error = await failureOf("stall-after-headers");
    expect(error).toBeInstanceOf(RpcTransportError);
    expect(error).toMatchObject({ failure: "timeout", message: expect.stringMatching(/timeout/) });
    expect(error).not.toBeInstanceOf(TypeError);
  });

  it("turns a truncated body into a network transport error", async () => {
    const error = await failureOf("truncated-body", 2_000);
    expect(error).toBeInstanceOf(RpcTransportError);
    expect(error).toMatchObject({ failure: "network" });
  });

  it("rejects a 200 response whose body is not a JSON-RPC object", async () => {
    const error = await failureOf("not-json");
    expect(error).toBeInstanceOf(RpcTransportError);
    expect(error).toMatchObject({ failure: "malformed" });
  });

  it("keeps HTTP status errors recognisable by status", async () => {
    const error = await failureOf("http-502");
    expect(error).not.toBeInstanceOf(RpcTransportError);
    expect(error).toMatchObject({ response: { status: 502 } });
    expect(isTransientAtomicError(error)).toBe(true);
  });

  it("requires a positive timeout so a stall can never hang", () => {
    expect(() => createRpcServer({ url: "https://rpc.invalid", timeoutMs: 0 })).toThrow(/timeout/);
  });

  it("is classified as transient by the atomic worker for both stall shapes", async () => {
    for (const fault of ["stall-after-headers", "truncated-body"] as const) {
      expect(isTransientAtomicError(await failureOf(fault, 400))).toBe(true);
    }
  });
});

describe("RPC pool with a body that stalls or is cut off", () => {
  it.each(["stall-after-headers", "truncated-body"] as const)(
    "fails over and opens the circuit on %s",
    async (fault) => {
      const bad = await endpoint(fault);
      const good = await endpoint("healthy");
      const pool = new RpcPool(
        [bad.url, good.url],
        {},
        { requestTimeoutMs: 300, failureThreshold: 1, cooldownMs: 60_000 },
      );
      const health = await pool.withEndpoint("health", ({ server }) => server.getHealth());
      expect(health.status).toBe("healthy");
      expect(pool.statuses()[0]).toMatchObject({ healthy: false, failures: 1 });
      expect(pool.statuses()[0]?.cooldownUntil).not.toBeNull();
      expect(pool.statuses()[1]).toMatchObject({ healthy: true });
      // The tripped endpoint is skipped while it cools down.
      await pool.withEndpoint("health", ({ server }) => server.getHealth());
      expect(bad.requests()).toBe(1);
    },
  );

  it("reports an aggregate transport failure when every endpoint stalls", async () => {
    const only = await endpoint("stall-after-headers");
    const pool = new RpcPool([only.url], {}, { requestTimeoutMs: 300 });
    const error = await pool
      .withEndpoint("health", ({ server }) => server.getHealth())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    expect(isTransientAtomicError(error)).toBe(true);
  });

  it("counts a stalled endpoint as unhealthy in the probe", async () => {
    const bad = await endpoint("stall-after-headers");
    const pool = new RpcPool([bad.url], {}, { requestTimeoutMs: 300 });
    const [status] = await pool.probeAll();
    expect(status).toMatchObject({ healthy: false });
  });
});

describe("JSON-RPC envelope validation at the transport boundary (real SDK, HTTP 200)", () => {
  const gateway = { body: JSON.stringify({ status: "upstream unavailable" }) };

  type Outcome = { resolved: unknown } | { rejected: unknown };
  async function health(body: string): Promise<Outcome> {
    const fixture = await endpoint({ body });
    const server = createRpcServer({ url: fixture.url, allowHttp: true, timeoutMs: 1_000 });
    return server.getHealth().then(
      (value) => ({ resolved: value }),
      (error: unknown) => ({ rejected: error }),
    );
  }

  it.each([
    ["a gateway JSON object", gateway.body],
    ["a JSON array (batch response)", JSON.stringify([{ jsonrpc: "2.0", id: 1, result: {} }])],
    ["JSON null", "null"],
    ["a JSON string", '"ok"'],
    [
      "an envelope with result and error",
      '{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-1,"message":"x"}}',
    ],
    ["an envelope with neither result nor error", '{"jsonrpc":"2.0","id":1}'],
    ["a result without the jsonrpc marker", '{"id":1,"result":{"status":"healthy"}}'],
    ["a non-object error member", '{"jsonrpc":"2.0","id":1,"error":"boom"}'],
  ])("rejects %s as a malformed transport error", async (_name, body) => {
    const outcome = await health(body);
    if (!("rejected" in outcome)) throw new Error("expected a rejection");
    expect(outcome.rejected).toBeInstanceOf(RpcTransportError);
    expect(outcome.rejected).toMatchObject({ failure: "malformed" });
    expect(isTransientAtomicError(outcome.rejected)).toBe(true);
  });

  it("the unvalidated SDK would have resolved the gateway object to undefined", async () => {
    const fixture = await endpoint(gateway);
    const bare = new rpc.Server(fixture.url, { allowHttp: true });
    await expect(bare.getHealth()).resolves.toBeUndefined();
  });

  it("passes a valid error envelope through unchanged for the SDK to throw", async () => {
    const outcome = await health(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32601, message: "method not found" },
      }),
    );
    expect(outcome).toEqual({ rejected: { code: -32601, message: "method not found" } });
  });

  it("passes a valid result envelope through unchanged", async () => {
    const outcome = await health(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { status: "healthy", latestLedger: 7 } }),
    );
    expect(outcome).toEqual({ resolved: { status: "healthy", latestLedger: 7 } });
  });

  it("a data call on a gateway body is a classified transport error, not an SDK parser error", async () => {
    const fixture = await endpoint(gateway);
    const server = createRpcServer({ url: fixture.url, allowHttp: true, timeoutMs: 1_000 });
    for (const call of [
      () => server.getLatestLedger(),
      () => server.getLedgerEntries(new Contract(CONTRACT).getFootprint()),
      () => server.getTransaction("0".repeat(64)),
    ]) {
      const error = await call().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RpcTransportError);
      expect(isTransientAtomicError(error)).toBe(true);
    }
  });

  it("keeps HTTP error statuses on the status path", async () => {
    const error = await failureOf("http-502");
    expect(error).toMatchObject({ response: { status: 502 } });
    expect(error).not.toBeInstanceOf(RpcTransportError);
  });
});

describe("health probe and resolution quorum with a non-envelope 200", () => {
  const gatewayBody = JSON.stringify({ status: "upstream unavailable" });

  it("probeAll reports a gateway object as unhealthy", async () => {
    const bad = await endpoint({ body: gatewayBody });
    const pool = new RpcPool([bad.url], {}, { requestTimeoutMs: 500 });
    const [status] = await pool.probeAll();
    expect(status).toMatchObject({ healthy: false });
    expect(status?.lastError).toMatch(/not a JSON-RPC 2.0 response/);
  });

  it("probeAll requires an explicit healthy status even from a well-formed envelope", async () => {
    const odd = await endpoint({
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { status: "syncing" } }),
    });
    const empty = await endpoint({ body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }) });
    const good = await endpoint("healthy");
    const pool = new RpcPool([odd.url, empty.url, good.url], {}, { requestTimeoutMs: 500 });
    const statuses = await pool.probeAll();
    expect(statuses.map((status) => status.healthy)).toEqual([false, false, true]);
  });

  it("the non-envelope endpoint does not count toward the pre-signing quorum", async () => {
    const bad = await endpoint({ body: gatewayBody });
    const good = await endpoint("healthy");
    const pool = new RpcPool([bad.url, good.url], {}, { requestTimeoutMs: 500 });
    await expect(assertResolutionRpcReady(pool, 2)).rejects.toBeInstanceOf(RpcUnavailableError);
    await expect(assertResolutionRpcReady(pool, 1)).resolves.toBeUndefined();
  });
});
