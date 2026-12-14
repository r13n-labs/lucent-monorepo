import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { loadMonitoringConfig } from "../src/monitoring/config.js";
import { sendTelegram, drainOutbox } from "../src/monitoring/delivery.js";
import { MonitoringStore } from "../src/monitoring/store.js";
import type { Check, Collection, MonitoringConfig, Notification } from "../src/monitoring/types.js";

const start = new Date("2026-11-22T12:00:00Z");
const policy = { warningDwellMs: 30000, recoveryDwellMs: 60000, reminderMs: 3600000 };
const sample = (status: Check["status"], evidence = "100"): Check => ({
  key: "oracle:xlm",
  category: "oracle",
  status,
  summary: `Oracle ${status}`,
  observedAt: start.toISOString(),
  evidence,
  details: {},
});
const collection = (check: Check): Collection => ({ checks: [check], events: [], checkpoints: {} });
const after = (milliseconds: number) => new Date(start.getTime() + milliseconds);
const notification: Notification = {
  id: "test-alert",
  kind: "incident",
  category: "oracle",
  severity: "critical",
  summary: "Oracle stale",
  createdAt: start.toISOString(),
  details: {},
};
const telegram = { token: "not-a-real-token", chatId: "-100123", topicId: 42 };

describe("durable monitor state", () => {
  it("shows intentionally unconfigured coverage without paging for undeployed bots", () => {
    const store = new MonitoringStore(":memory:");
    try {
      const check = {
        ...sample("unknown"),
        key: "bot:coverage",
        category: "bots" as const,
        notify: false,
      };
      store.ingest(collection(check), policy, start);
      store.ingest(collection(check), policy, after(3600000));
      expect(store.checks()[0]?.status).toBe("unknown");
      expect(store.outbox()).toHaveLength(0);
    } finally {
      store.close();
    }
  });
  it("dwells warnings, immediately escalates, preserves incident on missing evidence, and needs distinct fresh recovery", () => {
    const store = new MonitoringStore(":memory:");
    try {
      store.ingest(collection(sample("warning")), policy, start);
      expect(store.outbox()).toHaveLength(0);
      store.ingest(collection(sample("warning")), policy, after(30000));
      expect(store.outbox()).toHaveLength(1);
      store.ingest(collection(sample("critical")), policy, after(31000));
      expect(store.outbox()).toHaveLength(2);
      store.ingest(collection(sample("unknown")), policy, after(40000));
      expect(store.incidents()[0]?.check.status).toBe("critical");
      store.ingest(collection(sample("ok", "101")), policy, after(60000));
      store.ingest(collection(sample("ok", "101")), policy, after(180000));
      expect(store.incidents()).toHaveLength(1);
      store.ingest(collection(sample("ok", "102")), policy, after(181000));
      expect(store.incidents()).toHaveLength(0);
      expect(store.outbox().map((row) => row.notification.kind)).toEqual([
        "incident",
        "incident",
        "recovery",
      ]);
    } finally {
      store.close();
    }
  });

  it("requires a new healthy observation after the recovery dwell, not cached healthy evidence", () => {
    const store = new MonitoringStore(":memory:");
    try {
      store.ingest(collection(sample("critical")), policy, start);
      store.ingest(collection(sample("ok", "101")), policy, after(1000));
      store.ingest(collection(sample("ok", "102")), policy, after(2000));
      store.ingest(collection(sample("ok", "102")), policy, after(70000));
      expect(store.incidents()).toHaveLength(1);
      store.ingest(collection(sample("ok", "103")), policy, after(71000));
      expect(store.incidents()).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("atomically persists events, deduplication, outbox and checkpoints across restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-monitor-"));
    const path = join(directory, "state.sqlite");
    let store = new MonitoringStore(path, "scope-a");
    const batch: Collection = {
      checks: [],
      checkpoints: { events: "500" },
      events: [
        {
          id: "contract:event-1",
          category: "admin",
          severity: "warning",
          summary: "Risk changed",
          observedAt: start.toISOString(),
          details: {},
        },
      ],
    };
    try {
      store.ingest(batch, policy, start);
      const id = store.outbox()[0]!.id;
      store.updateDelivery(id, { state: "sending", attempts: 1 });
      store.close();
      store = new MonitoringStore(path, "scope-a");
      store.ingest(batch, policy, after(30000));
      expect(store.events()).toHaveLength(1);
      expect(store.outbox()).toHaveLength(1);
      expect(store.checkpoints()).toEqual({ events: "500" });
      expect(store.outbox()[0]?.state).toBe("uncertain");
      store.resolveDelivery(id, "sent", after(31000));
      expect(store.outbox()[0]?.state).toBe("sent");
      expect(() => store.resolveDelivery(id, "retry", after(32000))).toThrow("Only uncertain");
      expect(() => new MonitoringStore(path, "scope-b")).toThrow("scope changed");
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rolls back all changes if any event or checkpoint cannot be serialized", () => {
    const store = new MonitoringStore(":memory:");
    try {
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      const batch = {
        checks: [sample("critical")],
        events: [],
        checkpoints: { broken: cyclic },
      } as unknown as Collection;
      expect(() => store.ingest(batch, policy, start)).toThrow();
      expect(store.checks()).toEqual([]);
      expect(store.outbox()).toEqual([]);
      expect(store.checkpoints()).toEqual({});
      expect(store.lastCycleAt()).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe("Telegram delivery evidence", () => {
  it("accepts only a receipt matching both chat and topic", async () => {
    const good = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 7, chat: { id: -100123 }, message_thread_id: 42 },
        }),
      ),
    );
    expect(await sendTelegram(notification, telegram, 1000, good)).toEqual({
      state: "sent",
      receipt: "-100123:7",
    });
    const wrong = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 7, chat: { id: -100123 }, message_thread_id: 43 },
        }),
      ),
    );
    expect((await sendTelegram(notification, telegram, 1000, wrong)).state).toBe("uncertain");
  });
  it("retries only explicit rejection; lost response and server failure are uncertain", async () => {
    const reject = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 120 } }),
          { status: 429 },
        ),
      );
    expect(await sendTelegram(notification, telegram, 1000, reject)).toEqual({
      state: "pending",
      retryAfterMs: 120000,
    });
    const timeout = vi.fn().mockRejectedValue(new Error("token-bearing-url"));
    expect((await sendTelegram(notification, telegram, 1000, timeout)).state).toBe("uncertain");
    const server = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: false, error_code: 500 }), { status: 500 }),
      );
    expect((await sendTelegram(notification, telegram, 1000, server)).state).toBe("uncertain");
  });
  it("records intent before send and never retries an uncertain request", async () => {
    const store = new MonitoringStore(":memory:");
    const config = { telegram, requestTimeoutMs: 1000 } as MonitoringConfig;
    try {
      store.ingest(collection(sample("critical")), policy, start);
      const fetcher = vi.fn(async () => {
        expect(store.outbox()[0]?.state).toBe("sending");
        throw new Error("lost acknowledgement");
      });
      await drainOutbox(store, config, start, fetcher);
      await drainOutbox(store, config, after(60000), fetcher);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(store.outbox()[0]?.state).toBe("uncertain");
    } finally {
      store.close();
    }
  });
  it("disabled transport cannot send or discard queued alerts", async () => {
    const store = new MonitoringStore(":memory:");
    try {
      store.ingest(collection(sample("critical")), policy, start);
      const fetcher = vi.fn();
      await drainOutbox(store, { telegram: null } as MonitoringConfig, start, fetcher);
      expect(fetcher).not.toHaveBeenCalled();
      expect(store.outbox()[0]?.state).toBe("pending");
    } finally {
      store.close();
    }
  });
});

describe("monitor configuration", () => {
  const env = {
    LUCENT_DEPLOYMENT_FILE: "./config/testnet-xlm.json",
    LUCENT_RPC_URLS: "https://soroban-testnet.stellar.org",
    LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
    VIEWER_PUBLIC_KEY: "GA4RHHEWWFU2KMON4GRN4TQI5G26CSXQQT5WPVSIKUDBSW7X7MF5AIZT",
  };
  it("uses public read-only defaults and rejects incomplete destination or secret accounts", () => {
    const config = loadMonitoringConfig(env);
    expect(config.telegram).toBeNull();
    expect(config.host).toBe("127.0.0.1");
    expect(() => loadMonitoringConfig({ ...env, MONITOR_TELEGRAM_TOKEN: "token" })).toThrow(
      "set together",
    );
    expect(() => loadMonitoringConfig({ ...env, MONITOR_WATCHED_ACCOUNTS: "S-secret" })).toThrow(
      "public Stellar accounts",
    );
    expect(() =>
      loadMonitoringConfig({
        ...env,
        MONITOR_BOTS_JSON:
          '[{"name":"bot","url":"file:///tmp/socket","kind":"ttl","maxAgeMs":1000}]',
      }),
    ).toThrow();
  });
});
