import { Registry } from "prom-client";
import { afterEach, describe, expect, it } from "vitest";

import { BotMetrics } from "../src/liquidation/observability/metrics.js";
import { RedemptionMetrics } from "../src/redemption/observability/metrics.js";
import { RpcRequestMetrics } from "../src/shared/observability/rpc-request-metrics.js";
import { type RpcRequestRecord, createRpcServer } from "../src/shared/stellar/rpc-server.js";
import { TtlMetrics } from "../src/ttl/observability/metrics.js";
import { FakeSorobanRpc } from "./fake-soroban-rpc.js";
import { MAINNET_PASSPHRASE } from "./rpc-budget-harness.js";
import { type RpcFault, startFaultServer } from "./rpc-fault-server.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function fake(): Promise<FakeSorobanRpc> {
  const server = new FakeSorobanRpc(MAINNET_PASSPHRASE);
  await server.start();
  closers.push(() => server.stop());
  return server;
}

describe("RPC request counters at the transport boundary", () => {
  it("records the JSON-RPC method, outcome and response size of every request", async () => {
    const rpc = await fake();
    const records: RpcRequestRecord[] = [];
    const server = createRpcServer({
      url: rpc.url,
      allowHttp: true,
      timeoutMs: 5_000,
      observer: (record) => records.push(record),
    });
    await server.getHealth();
    await server.getLatestLedger();
    await server.getEvents({ startLedger: rpc.ledger, filters: [], limit: 1 });

    expect(records.map((record) => [record.method, record.outcome])).toEqual([
      ["getHealth", "ok"],
      ["getLatestLedger", "ok"],
      ["getEvents", "ok"],
    ]);
    const ledger = records.find((record) => record.method === "getLatestLedger");
    expect(ledger?.responseBytes).toBeGreaterThan(1_000_000);
    expect(rpc.counts()).toEqual({ getHealth: 1, getLatestLedger: 1, getEvents: 1 });
  });

  it("classifies a JSON-RPC error, HTTP status classes and malformed bodies", async () => {
    const rpc = await fake();
    const records: RpcRequestRecord[] = [];
    const server = createRpcServer({
      url: rpc.url,
      allowHttp: true,
      timeoutMs: 5_000,
      observer: (record) => records.push(record),
    });
    const attempt = async (failure: FakeSorobanRpc["failure"]) => {
      rpc.failure = failure;
      await server.getHealth().catch(() => undefined);
    };
    await attempt({
      status: 200,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "bad" } }),
    });
    await attempt({ status: 429 });
    await attempt({ status: 404 });
    await attempt({ status: 503 });
    await attempt({ status: 200, body: JSON.stringify({ unexpected: true }) });
    expect(records.map((record) => record.outcome)).toEqual([
      "rpc_error",
      "http_429",
      "http_4xx",
      "http_5xx",
      "malformed",
    ]);
  });

  it.each([
    ["stall-after-headers", "timeout"],
    ["truncated-body", "network"],
  ] as const satisfies ReadonlyArray<readonly [RpcFault, string]>)(
    "classifies a %s response as %s",
    async (fault, outcome) => {
      const fixture = await startFaultServer(fault);
      closers.push(fixture.close);
      const records: RpcRequestRecord[] = [];
      const server = createRpcServer({
        url: fixture.url,
        allowHttp: true,
        timeoutMs: 300,
        observer: (record) => records.push(record),
      });
      await server.getHealth().catch(() => undefined);
      expect(records.map((record) => record.outcome)).toEqual([outcome]);
    },
  );

  it("does not let a failing observer break the request", async () => {
    const rpc = await fake();
    const server = createRpcServer({
      url: rpc.url,
      allowHttp: true,
      timeoutMs: 5_000,
      observer: () => {
        throw new Error("metrics are down");
      },
    });
    await expect(server.getHealth()).resolves.toMatchObject({ status: "healthy" });
  });

  it("exposes counters per keeper with their existing naming and no URL, key or host", async () => {
    const rpc = await fake();
    const secretPath = new URL(rpc.url).pathname.slice(1);
    const keepers = [
      {
        metrics: new BotMetrics("mainnet"),
        requests: "lucent_rpc_requests_total",
        service: "liquidation",
      },
      {
        metrics: new RedemptionMetrics("mainnet", 500n),
        requests: "lucent_redemption_rpc_requests_total",
        service: "redemption",
      },
      {
        metrics: new TtlMetrics("mainnet"),
        requests: "lucent_ttl_rpc_requests_total",
        service: "ttl",
      },
    ];
    for (const { metrics, requests, service } of keepers) {
      const server = createRpcServer({
        url: rpc.url,
        allowHttp: true,
        timeoutMs: 5_000,
        observer: metrics.rpcRequests.observer("read"),
      });
      await server.getHealth();
      await server.getLatestLedger();
      const text = await metrics.registry.metrics();
      expect(text).toContain(
        `${requests}{service="${service}",role="read",method="getHealth",outcome="ok"} 1`,
      );
      expect(text).toContain(`method="getLatestLedger"`);
      expect(text).toMatch(/_rpc_response_bytes_total\{[^}]*method="getLatestLedger"[^}]*\} \d{7}/);
      expect(text).not.toContain(secretPath);
      expect(text).not.toContain("127.0.0.1");
      expect(text).not.toContain(String(new URL(rpc.url).port));
    }
  });

  it("keeps method labels to a closed, URL-free set", async () => {
    const registry = new Registry();
    const metrics = new RpcRequestMetrics(registry, "test", "lucent_test_rpc");
    metrics.observer("read")({ method: "getHealth", outcome: "ok", responseBytes: 0 });
    const text = await registry.metrics();
    expect(text).toContain('lucent_test_rpc_requests_total{service="test",role="read"');
    expect(text).not.toContain("lucent_test_rpc_response_bytes_total{");
  });
});
