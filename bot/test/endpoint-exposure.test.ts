import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/liquidation/config/schema.js";
import { buildApi } from "../src/liquidation/observability/api.js";
import { BotMetrics } from "../src/liquidation/observability/metrics.js";
import { TelegramBot } from "../src/liquidation/observability/telegram-bot.js";
import type { LucentReader } from "../src/liquidation/ports/lucent-reader.js";
import { SqliteStore } from "../src/liquidation/storage/sqlite-store.js";
import { loadMonitoringConfig } from "../src/monitoring/config.js";
import { notificationText } from "../src/monitoring/delivery.js";
import { collectHealth } from "../src/monitoring/health.js";
import { buildMonitoringApi } from "../src/monitoring/service.js";
import { MonitoringStore } from "../src/monitoring/store.js";
import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import { buildRedemptionApi } from "../src/redemption/observability/api.js";
import { RedemptionMetrics } from "../src/redemption/observability/metrics.js";
import type { RedemptionReader } from "../src/redemption/ports/redemption-reader.js";
import { RedemptionMonitor } from "../src/redemption/services/monitor.js";
import { AlertManager } from "../src/shared/observability/alert-manager.js";
import { RpcPool, type RpcEndpointStatus } from "../src/shared/stellar/rpc-pool.js";
import { endpointLabel } from "../src/shared/stellar/rpc-url.js";
import { loadTtlConfig } from "../src/ttl/config/schema.js";
import type { TtlAuditSnapshot } from "../src/ttl/domain/ttl-target.js";
import { buildTtlApi } from "../src/ttl/observability/api.js";
import { TtlMetrics } from "../src/ttl/observability/metrics.js";
import { TtlAuditService } from "../src/ttl/services/audit-service.js";
import { branch } from "./helpers.js";

// Synthetic only: none of these is a real credential.
const PATH_KEY = "SYNTHETIC-PATH-KEY-7f3a91c2";
const USERINFO = "SYNTHETIC-USERINFO-9d41e0b7";
const QUERY_TOKEN = "SYNTHETIC-QUERY-TOKEN-5b28c6d4";
const TELEGRAM_TOKEN = "123456:SYNTHETIC-TELEGRAM-TOKEN";
const SECRETS = [PATH_KEY, USERINFO, QUERY_TOKEN, TELEGRAM_TOKEN];

/** Carries all three secrets: key in the path, credential in the userinfo, token in the query. */
const LEAKY_URL = `https://operator:${USERINFO}@rpc.example.test/v2/${PATH_KEY}?token=${QUERY_TOKEN}`;
/** What a real pool can hold (the loader rejects userinfo and query) and really fails against. */
const REFUSED_URL = `http://127.0.0.1:1/v2/${PATH_KEY}`;

const viewer = "GAOOEZW2KCYC34NQAXCPCYIHW2BKKVBODVOXGNGYEHLJ4OIU5O7HYBGM";
const localDeployment = resolve(import.meta.dirname, "fixtures/local-deployment.json");
const testnetDeployment = resolve(import.meta.dirname, "fixtures/testnet-deployment.json");

function expectNoSecret(text: string, where: string): void {
  for (const secret of SECRETS) {
    expect(text.includes(secret), `${where} contains ${secret}`).toBe(false);
  }
  expect(text.includes("rpc.example.test/v2"), `${where} contains the URL path`).toBe(false);
}

function leakyStatuses(healthy: boolean): RpcEndpointStatus[] {
  return [
    {
      url: LEAKY_URL,
      healthy,
      failures: healthy ? 0 : 3,
      lastError: healthy ? null : "RPC network error",
      lastSuccessAt: null,
      lastFailureAt: null,
      cooldownUntil: null,
    },
  ];
}

/** A pool whose endpoint carries every kind of secret, as a misconfigured one could. */
class LeakyPool extends RpcPool {
  constructor(private readonly healthy = false) {
    super(["https://placeholder.example.test"]);
  }
  override statuses(): RpcEndpointStatus[] {
    return leakyStatuses(this.healthy);
  }
  override async probeAll(): Promise<RpcEndpointStatus[]> {
    return this.statuses();
  }
}

/** The error a real failing RPC produces, thrown through the real pool and transport. */
async function realRpcFailure(): Promise<Error> {
  const pool = new RpcPool([REFUSED_URL], {}, { requestTimeoutMs: 500 });
  const error = await pool
    .withEndpoint("read", ({ server }) => server.getHealth())
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("endpointLabel", () => {
  it("keeps only the host and a short hash, never userinfo, path, query or fragment", () => {
    const label = endpointLabel(`${LEAKY_URL}#frag-secret`);
    expect(label).toMatch(/^fp=[0-9a-f]{12} host=rpc\.example\.test$/);
    expectNoSecret(label, "label");
    expect(label).not.toContain("frag-secret");
    expect(label).not.toContain("operator");
  });

  it("keeps a port, and tells apart endpoints that share a host", () => {
    const first = endpointLabel("https://rpc.example.test:8443/v2/key-one");
    const second = endpointLabel("https://rpc.example.test:8443/v2/key-two");
    expect(first).toContain("host=rpc.example.test:8443");
    expect(first).not.toBe(second);
    expect(endpointLabel("https://rpc.example.test:8443/v2/key-one")).toBe(first);
  });

  it("never echoes a value that is not a URL", () => {
    const label = endpointLabel(`not a url ${PATH_KEY}`);
    expect(label).toMatch(/^fp=[0-9a-f]{12} host=unparsable$/);
    expectNoSecret(label, "label");
  });

  it("is not itself a URL", () => {
    expect(() => new URL(endpointLabel(LEAKY_URL))).toThrow();
  });
});

describe("liquidation keeper", () => {
  it("exposes no endpoint secret over HTTP or in logs during an RPC failure", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-exposure-"));
    directories.push(directory);
    const config = loadConfig({
      LUCENT_DEPLOYMENT_FILE: localDeployment,
      LUCENT_RPC_URLS: REFUSED_URL,
      VIEWER_PUBLIC_KEY: viewer,
      DATA_PATH: join(directory, "state.sqlite"),
      LOG_LEVEL: "info",
    });
    const configured = config.deployment.branches[0]!;
    const store = new SqliteStore(config.runtime.dataPath);
    store.registerBranch(configured, "fingerprint");
    const failure = await realRpcFailure();
    const reader = {
      async readLatestTrove() {
        throw failure;
      },
      async readBranchPolicy() {
        throw failure;
      },
    } as unknown as LucentReader;
    const logs: string[] = [];
    const app = buildApi({
      config,
      store,
      reader,
      metrics: new BotMetrics("local"),
      rpcPool: new LeakyPool(),
      logStream: { write: (message) => void logs.push(message) },
    });
    const bodies: string[] = [];
    for (const url of [
      "/health/live",
      "/health/ready",
      "/metrics",
      "/v1/branches",
      "/v1/execution",
      `/v1/branches/${configured.id}/troves`,
      `/v1/branches/${configured.id}/candidates`,
      `/v1/branches/${configured.id}/troves/1`,
    ]) {
      const response = await app.inject({ method: "GET", url });
      bodies.push(`${url}\n${response.body}`);
    }
    const metrics = bodies.find((body) => body.startsWith("/metrics")) ?? "";
    expect(metrics).toContain('lucent_rpc_healthy{endpoint="fp=');
    expect(metrics).toContain("host=rpc.example.test");
    expectNoSecret(bodies.join("\n"), "liquidation HTTP responses");
    expect(logs.join("")).toContain("live trove refresh failed");
    expectNoSecret(logs.join(""), "liquidation logs");
    await app.close();
    store.close();
  });

  it("does not log a Telegram token when polling fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        throw new TypeError(`Failed to parse URL from ${input}`);
      }),
    );
    const warnings: unknown[] = [];
    const bot = new TelegramBot(
      TELEGRAM_TOKEN,
      { handle: async () => ({ text: "" }) } as never,
      { warn: (data: unknown) => warnings.push(data) } as never,
    );
    bot.start();
    await vi.waitFor(() => expect(warnings.length).toBeGreaterThan(0));
    await bot.stop();
    expectNoSecret(JSON.stringify(warnings), "Telegram bot logs");
  });

  it("does not log an alert transport failure that quotes a token-bearing URL", async () => {
    const warnings: unknown[] = [];
    const alerts = new AlertManager(
      {
        send: async () => {
          throw new TypeError(
            `Failed to parse URL from https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`,
          );
        },
      },
      {
        warn: (data: unknown) => warnings.push(data),
        info: () => undefined,
        error: () => undefined,
      } as never,
      60_000,
    );
    await alerts.incident({
      severity: "error",
      eventClass: "test",
      branchId: null,
      incidentKey: "k",
      message: "failure",
    });
    expect(warnings.length).toBeGreaterThan(0);
    expectNoSecret(JSON.stringify(warnings), "alert transport logs");
  });
});

describe("redemption keeper", () => {
  it("exposes no endpoint secret over HTTP or in logs during an RPC failure", async () => {
    const config = loadRedemptionConfig({
      LUCENT_DEPLOYMENT_FILE: localDeployment,
      LUCENT_RPC_URLS: REFUSED_URL,
      REDEMPTION_VIEWER_PUBLIC_KEY: viewer,
      REDEMPTION_LOG_LEVEL: "silent",
    });
    const failure = await realRpcFailure();
    const reader: RedemptionReader = {
      async readSnapshot() {
        throw failure;
      },
    };
    const metrics = new RedemptionMetrics("local", config.runtime.maximumFee);
    const logs: unknown[] = [];
    const monitor = new RedemptionMonitor(reader, config.runtime.amount, 60_000, metrics, {
      info: (data) => logs.push(data),
      warn: (data) => logs.push(data),
    });
    await monitor.start();
    const app = buildRedemptionApi({
      config,
      monitor,
      reader,
      metrics,
      rpcPool: new LeakyPool(),
      submitRpcPool: new LeakyPool(),
    });
    const bodies: string[] = [];
    for (const url of [
      "/health/live",
      "/health/ready",
      "/metrics",
      "/v1/redemption/status",
      "/v1/redemption/quote",
      "/v1/redemption/quote?amount_base_units=10000000",
    ]) {
      const response = await app.inject({ method: "GET", url });
      bodies.push(`${url}\n${response.body}`);
    }
    const body = bodies.find((value) => value.startsWith("/metrics")) ?? "";
    expect(body).toContain('role="read"');
    expect(body).toContain('role="submit"');
    expect(body).toContain("host=rpc.example.test");
    expect(bodies.join("\n")).toContain("RPC network error");
    expectNoSecret(bodies.join("\n"), "redemption HTTP responses");
    expect(logs.length).toBeGreaterThan(0);
    expectNoSecret(JSON.stringify(logs), "redemption logs");
    await monitor.stop();
    await app.close();
  });
});

describe("TTL keeper", () => {
  it("exposes no endpoint secret over HTTP or in logs during an RPC failure", async () => {
    const config = loadTtlConfig({
      LUCENT_ENV: "testnet",
      LUCENT_DEPLOYMENT_FILE: testnetDeployment,
      LUCENT_RPC_URLS: "https://rpc.example.test",
      LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
      TTL_LOG_LEVEL: "silent",
    });
    const failure = await realRpcFailure();
    const logs: unknown[] = [];
    const metrics = new TtlMetrics("testnet");
    const service = new TtlAuditService(
      {
        audit: async (): Promise<TtlAuditSnapshot> => {
          throw failure;
        },
      },
      {
        initialize: () => undefined,
        saveSnapshot: () => undefined,
        listTargets: () => [],
        close: () => undefined,
      },
      60_000,
      metrics,
      { info: (data) => logs.push(data), warn: (data) => logs.push(data) },
    );
    await service.start();
    const app = buildTtlApi({
      config,
      service,
      metrics,
      rpcPool: new LeakyPool(),
      submitRpcPool: new LeakyPool(),
    });
    const bodies: string[] = [];
    for (const url of [
      "/health/live",
      "/health/ready",
      "/metrics",
      "/v1/ttl/status",
      "/v1/ttl/plan",
    ]) {
      const response = await app.inject({ method: "GET", url });
      bodies.push(`${url}\n${response.body}`);
    }
    const body = bodies.find((value) => value.startsWith("/metrics")) ?? "";
    expect(body).toContain("host=rpc.example.test");
    expectNoSecret(bodies.join("\n"), "TTL HTTP responses");
    expect(logs.length).toBeGreaterThan(0);
    expectNoSecret(JSON.stringify(logs), "TTL logs");
    await service.stop();
    await app.close();
  });
});

describe("internal monitoring service", () => {
  it("exposes no endpoint or Telegram secret over HTTP, in persisted rows or in alert text", async () => {
    const config = loadMonitoringConfig({
      VIEWER_PUBLIC_KEY: viewer,
      LUCENT_ENV: "testnet",
      LUCENT_DEPLOYMENT_FILE: "./config/testnet-xlm.json",
      LUCENT_RPC_URLS: "https://rpc.example",
      LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
      MONITOR_BOTS_JSON: "[]",
      MONITOR_TELEGRAM_TOKEN: TELEGRAM_TOKEN,
      MONITOR_TELEGRAM_CHAT_ID: "1",
    });
    config.deployment.rpcUrls = [LEAKY_URL];
    config.deployment.branches = [branch];
    config.bots = [
      {
        name: "liquidation",
        kind: "liquidation",
        url: `http://127.0.0.1:1/${PATH_KEY}`,
        maxAgeMs: 60_000,
      },
    ];
    const fetcher = (async (input: string | URL | Request) => {
      throw new TypeError(`fetch failed: ${String(input)}`);
    }) as typeof fetch;
    const now = new Date("2026-11-22T12:00:00Z");
    const collection = await collectHealth(config, now, fetcher);
    const store = new MonitoringStore(":memory:");
    store.ingest(
      collection,
      { warningDwellMs: 0, recoveryDwellMs: 60_000, reminderMs: 3_600_000 },
      now,
    );
    const app = buildMonitoringApi(store, config);
    const bodies: string[] = [JSON.stringify(collection)];
    for (const url of [
      "/health/live",
      "/health/ready",
      "/metrics",
      "/v1/monitoring/status",
      "/v1/monitoring/events",
      "/v1/monitoring/outbox",
    ]) {
      const response = await app.inject({ method: "GET", url });
      bodies.push(`${url}\n${response.body}`);
    }
    const outbox = store.outbox(null, 200, 0);
    expect(outbox.length).toBeGreaterThan(0);
    bodies.push(...outbox.map((row) => notificationText(row.notification)));
    expectNoSecret(bodies.join("\n"), "monitoring surfaces");
    await app.close();
    store.close();
  });
});

/**
 * A label value (or help text) that is a hierarchical URL carrying a path, userinfo or a query, or
 * that looks like `host:port/path`. A bare scheme-less identifier such as `rpc:0` is not one.
 */
function urlLike(value: string): string | null {
  if (value.includes("://")) return "contains a URL";
  if (/^[^\s/]+:\d+\/\S/.test(value)) return "host:port/path";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return "userinfo";
  if (url.search) return "query";
  if (url.host !== "" && url.pathname !== "" && url.pathname !== "/") return "path";
  return null;
}

/** Every `name="value"` pair and every HELP text in a Prometheus text exposition. */
function renderedValues(exposition: string): { where: string; value: string }[] {
  const found: { where: string; value: string }[] = [];
  for (const line of exposition.split("\n")) {
    if (line.startsWith("# HELP ")) {
      found.push({ where: "help", value: line.replace(/^# HELP \S+ /, "") });
      continue;
    }
    if (line.startsWith("#")) continue;
    for (const match of line.matchAll(/([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) {
      found.push({ where: `label ${match[1]}`, value: match[2]!.replace(/\\(.)/g, "$1") });
    }
  }
  return found;
}

describe("no metric exposes a URL", () => {
  it("detects what it is meant to catch", () => {
    expect(urlLike("https://rpc.example.test/v2/key")).toBe("contains a URL");
    expect(urlLike("rpc.example.test:8443/v2/key")).toBe("host:port/path");
    expect(urlLike("https://user:pw@rpc.example.test")).toBe("contains a URL");
    expect(urlLike("rpc:0")).toBeNull();
    expect(urlLike("xlm")).toBeNull();
    expect(urlLike(endpointLabel(LEAKY_URL))).toBeNull();
  });

  it("renders no registered metric label or help text that parses as a URL with a path, userinfo or query", async () => {
    const liquidation = new BotMetrics("local");
    liquidation.recordRpcStatuses(leakyStatuses(true));
    const redemption = new RedemptionMetrics("local", 1n);
    redemption.recordRpcStatuses(leakyStatuses(false), "read");
    redemption.recordRpcStatuses(leakyStatuses(true), "submit");
    const ttl = new TtlMetrics("local");
    ttl.recordRpcStatuses(leakyStatuses(false), "read");
    ttl.recordRpcStatuses(leakyStatuses(true), "submit");

    const monitoring = new MonitoringStore(":memory:");
    const now = new Date("2026-11-22T12:00:00Z");
    monitoring.ingest(
      {
        checks: [
          {
            key: "rpc:0",
            category: "rpc",
            status: "critical",
            summary: "RPC 1 health could not be verified",
            details: {},
            observedAt: now.toISOString(),
            evidence: now.toISOString(),
          },
        ],
        events: [],
        checkpoints: {},
      },
      { warningDwellMs: 0, recoveryDwellMs: 60_000, reminderMs: 3_600_000 },
      now,
    );
    const monitoringApp = buildMonitoringApi(monitoring, {
      pollIntervalMs: 30_000,
      maxObservationAgeMs: 300_000,
      telegram: null,
    } as never);

    const expositions: Record<string, string> = {
      liquidation: await liquidation.registry.metrics(),
      redemption: await redemption.registry.metrics(),
      ttl: await ttl.registry.metrics(),
      monitoring: (await monitoringApp.inject({ method: "GET", url: "/metrics" })).body,
    };
    for (const [service, exposition] of Object.entries(expositions)) {
      const values = renderedValues(exposition);
      expect(values.length, `${service} rendered no labels`).toBeGreaterThan(0);
      if (service !== "monitoring") {
        expect(
          values.some((entry) => entry.where === "label endpoint"),
          `${service} did not render an endpoint label`,
        ).toBe(true);
      }
      for (const { where, value } of values) {
        expect(urlLike(value), `${service} ${where} = ${value}`).toBeNull();
      }
      expectNoSecret(exposition, `${service} metrics`);
    }
    await monitoringApp.close();
    monitoring.close();
  });
});
