import Fastify from "fastify";
import { describe, expect, it } from "vitest";

import { AlertManager } from "../src/shared/observability/alert-manager.js";
import type { AlertSink, OperationalAlert } from "../src/shared/observability/alert-sink.js";

class MemorySink implements AlertSink {
  readonly alerts: OperationalAlert[] = [];

  async send(alert: OperationalAlert): Promise<void> {
    this.alerts.push(alert);
  }
}

describe("alert manager", () => {
  it("deduplicates incidents and emits a single recovery", async () => {
    const app = Fastify({ logger: false });
    const sink = new MemorySink();
    let now = 1_000;
    const manager = new AlertManager(sink, app.log, 10_000, () => now);
    const alert = {
      severity: "error" as const,
      eventClass: "rpc",
      branchId: "xlm",
      incidentKey: "primary",
      message: "RPC unavailable",
    };

    expect(await manager.incident(alert)).toBe(true);
    expect(await manager.incident(alert)).toBe(false);
    now += 20_000;
    expect(await manager.recover({ ...alert, severity: "info", message: "RPC recovered" })).toBe(
      true,
    );
    expect(await manager.recover({ ...alert, severity: "info", message: "RPC recovered" })).toBe(
      false,
    );
    expect(sink.alerts).toHaveLength(2);
    expect(sink.alerts[1]).toMatchObject({ recovery: true, message: "RPC recovered" });
    await app.close();
  });

  it("alerts a recurring incident immediately after recovery", async () => {
    const app = Fastify({ logger: false });
    const sink = new MemorySink();
    let now = 1_000;
    const manager = new AlertManager(sink, app.log, 60_000, () => now);
    const incident = {
      severity: "error" as const,
      eventClass: "rpc",
      branchId: "xlm",
      incidentKey: "primary",
      message: "failed",
    };
    expect(await manager.incident(incident)).toBe(true);
    expect(await manager.recover({ ...incident, message: "recovered" })).toBe(true);
    now += 5_000;
    expect(await manager.incident(incident)).toBe(true);
    expect(await manager.incident(incident)).toBe(false);
    expect(sink.alerts.map((alert) => alert.message)).toEqual(["failed", "recovered", "failed"]);
    await app.close();
  });

  it("retries failed recovery delivery before closing an incident", async () => {
    const app = Fastify({ logger: false });
    const sent: string[] = [];
    let fail = false;
    const manager = new AlertManager(
      {
        send: async (alert) => {
          if (fail) throw new Error("offline");
          sent.push(alert.message);
        },
      },
      app.log,
      60_000,
    );
    const incident = {
      severity: "error" as const,
      eventClass: "rpc",
      branchId: null,
      incidentKey: "primary",
      message: "failed",
    };
    await manager.incident(incident);
    fail = true;
    expect(await manager.recover({ ...incident, message: "recovered" })).toBe(false);
    fail = false;
    expect(await manager.recover({ ...incident, message: "recovered" })).toBe(true);
    expect(await manager.incident(incident)).toBe(true);
    expect(sent).toEqual(["failed", "recovered", "failed"]);
    await app.close();
  });

  it("contains failures from optional transports", async () => {
    const app = Fastify({ logger: false });
    const manager = new AlertManager(
      { send: async () => Promise.reject(new Error("transport unavailable")) },
      app.log,
      1_000,
    );
    await expect(
      manager.notify({
        severity: "warn",
        eventClass: "test",
        branchId: null,
        incidentKey: "transport",
        message: "test alert",
      }),
    ).resolves.toBe(false);
    await app.close();
  });
});
