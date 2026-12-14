import { describe, expect, it } from "vitest";

import { buildMonitoringApi, monitorStatus } from "../src/monitoring/service.js";
import { MonitoringStore } from "../src/monitoring/store.js";
import type { MonitoringConfig } from "../src/monitoring/types.js";

const now = new Date("2026-11-22T12:00:00Z");
const policy = { warningDwellMs: 0, recoveryDwellMs: 60000, reminderMs: 3600000 };

describe("monitoring read API", () => {
  it("keeps old uncertain deliveries accessible through state-filtered bounded pagination", async () => {
    const store = new MonitoringStore(":memory:");
    const app = buildMonitoringApi(store, {
      pollIntervalMs: 30000,
      maxObservationAgeMs: 300000,
      telegram: null,
    } as MonitoringConfig);
    try {
      store.ingest(
        {
          checks: [],
          checkpoints: {},
          events: Array.from({ length: 205 }, (_, index) => ({
            id: `event-${index}`,
            category: "admin" as const,
            severity: "info" as const,
            summary: "admin action",
            observedAt: now.toISOString(),
            details: {},
          })),
        },
        policy,
        now,
      );
      store.updateDelivery("event:event-0", { state: "uncertain" });
      const first = await app.inject({ url: "/v1/monitoring/outbox?state=uncertain" });
      expect(first.json().outbox[0].id).toBe("event:event-0");
      expect(first.json().total).toBe(1);
      const page = await app.inject({ url: "/v1/monitoring/outbox?state=pending&limit=200" });
      expect(page.json().outbox).toHaveLength(200);
      expect(page.json().hasMore).toBe(true);
      const next = await app.inject({
        url: "/v1/monitoring/outbox?state=pending&offset=200&limit=200",
      });
      expect(next.json().outbox).toHaveLength(4);
      expect((await app.inject({ url: "/v1/monitoring/outbox?limit=1000000" })).statusCode).toBe(
        400,
      );
      expect((await app.inject({ method: "POST", url: "/v1/monitoring/outbox" })).statusCode).toBe(
        404,
      );
      expect(store.pendingDeliveries(now)).toHaveLength(10);
      expect(store.outboxCounts()).toEqual({ pending: 204, uncertain: 1, sending: 0, sent: 0 });
    } finally {
      await app.close();
      store.close();
    }
  });

  it("saved status uses persisted delivery mode and fails readiness for stale snapshots or delivery backlog", () => {
    const store = new MonitoringStore(":memory:");
    try {
      store.ingest(
        {
          checks: [
            {
              key: "rpc:0",
              category: "rpc",
              status: "ok",
              summary: "healthy",
              observedAt: now.toISOString(),
              evidence: "100",
              details: {},
            },
          ],
          events: [
            {
              id: "old",
              category: "admin",
              severity: "info",
              summary: "old event",
              observedAt: now.toISOString(),
              details: {},
            },
          ],
          checkpoints: {},
        },
        policy,
        now,
      );
      store.ingest(
        { checks: [], events: [], checkpoints: {} },
        policy,
        new Date(now.getTime() + 600000),
      );
      store.setDeliveryEnabled(true);
      expect(monitorStatus(store, 300000, new Date(now.getTime() + 600000)).reasons).toContain(
        "notification delivery backlog is stale",
      );
      store.setDeliveryEnabled(false);
      expect(monitorStatus(store, 300000, new Date(now.getTime() + 600000)).deliveryEnabled).toBe(
        false,
      );
      expect(monitorStatus(store, 300000, new Date(now.getTime() + 1000000)).fresh).toBe(false);
    } finally {
      store.close();
    }
  });
});
