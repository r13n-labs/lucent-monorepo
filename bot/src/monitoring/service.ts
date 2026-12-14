import Fastify from "fastify";

import { collectActivity } from "./activity.js";
import { collectHealth } from "./health.js";
import type { MonitoringStore, OutboxRow } from "./store.js";
import type { Collection, MonitoringConfig } from "./types.js";

export async function collectMonitoring(
  config: MonitoringConfig,
  checkpoints: Record<string, string>,
  now?: Date,
): Promise<Collection> {
  const health = await collectHealth(config, now);
  const heads = health.checks
    .filter((check) => check.category === "rpc" && check.status === "ok")
    .map((check) => check.details.latestLedger)
    .filter((value): value is number => typeof value === "number" && Number.isSafeInteger(value));
  const activity = await collectActivity(
    config,
    checkpoints,
    heads.length ? Math.max(...heads) : null,
    now,
  );
  return {
    checks: [...health.checks, ...activity.checks],
    events: [...health.events, ...activity.events],
    checkpoints: { ...health.checkpoints, ...activity.checkpoints },
  };
}

export function monitorStatus(
  store: MonitoringStore,
  maxAgeMs: number,
  now = new Date(),
  deliveryEnabled = store.deliveryEnabled(),
) {
  const checks = store.checks();
  const lastCycleAt = store.lastCycleAt();
  const fresh =
    lastCycleAt !== null &&
    now.getTime() - Date.parse(lastCycleAt) <= maxAgeMs &&
    now.getTime() >= Date.parse(lastCycleAt);
  const counts = store.outboxCounts();
  const reasons = checks
    .filter((check) => check.status !== "ok")
    .map((check) => `${check.key}: ${check.status}`);
  if (!fresh) reasons.unshift("monitor snapshot is missing or stale");
  if (!checks.length) reasons.push("no monitoring evidence");
  if (counts.uncertain) reasons.push("notification delivery requires reconciliation");
  if (deliveryEnabled && store.hasStaleDelivery(new Date(now.getTime() - maxAgeMs)))
    reasons.push("notification delivery backlog is stale");
  return {
    status: reasons.length === 0 ? "ready" : "not-ready",
    generatedAt: now.toISOString(),
    lastCycleAt,
    fresh,
    reasons,
    checks,
    incidents: store.incidents(),
    outbox: counts,
    deliveryEnabled,
  };
}

export function buildMonitoringApi(store: MonitoringStore, config: MonitoringConfig) {
  const app = Fastify({ logger: false });
  const status = () =>
    monitorStatus(
      store,
      Math.max(config.pollIntervalMs * 3, config.maxObservationAgeMs),
      new Date(),
      config.telegram !== null,
    );
  app.get("/health/live", async () => ({ status: "live" }));
  app.get("/health/ready", async (_request, reply) => {
    const value = status();
    return reply
      .code(value.status === "ready" ? 200 : 503)
      .send({ status: value.status, reasons: value.reasons });
  });
  app.get("/v1/monitoring/status", async () => status());
  app.get("/v1/monitoring/events", async () => ({ events: store.events() }));
  app.get<{ Querystring: { state?: string; limit?: string; offset?: string } }>(
    "/v1/monitoring/outbox",
    async (request, reply) => {
      const state = request.query.state ?? null;
      const limit = Number(request.query.limit ?? 100),
        offset = Number(request.query.offset ?? 0);
      if (
        (state !== null && !["pending", "sending", "sent", "uncertain"].includes(state)) ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 200 ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        return reply.code(400).send({ error: "Invalid state, limit (1–200), or offset" });
      const counts = store.outboxCounts();
      const total =
        state === null
          ? Object.values(counts).reduce((sum, count) => sum + count, 0)
          : counts[state as OutboxRow["state"]];
      return {
        outbox: store.outbox(state as OutboxRow["state"] | null, limit, offset),
        total,
        limit,
        offset,
        hasMore: offset + limit < total,
      };
    },
  );
  app.get("/metrics", async (_request, reply) => {
    const value = status();
    const lines = [
      "# HELP lucent_monitor_ready Fresh monitoring coverage is healthy",
      "# TYPE lucent_monitor_ready gauge",
      `lucent_monitor_ready ${value.status === "ready" ? 1 : 0}`,
      "# TYPE lucent_monitor_last_cycle_timestamp_seconds gauge",
      `lucent_monitor_last_cycle_timestamp_seconds ${value.lastCycleAt ? Math.floor(Date.parse(value.lastCycleAt) / 1000) : 0}`,
      "# TYPE lucent_monitor_check_status gauge",
    ];
    const statuses = { ok: 0, warning: 1, critical: 2, unknown: 3 };
    for (const check of value.checks)
      lines.push(
        `lucent_monitor_check_status{category=${JSON.stringify(check.category)},check=${JSON.stringify(check.key)}} ${statuses[check.status]}`,
      );
    lines.push("# TYPE lucent_monitor_outbox_count gauge");
    for (const [state, count] of Object.entries(value.outbox))
      lines.push(`lucent_monitor_outbox_count{state="${state}"} ${count}`);
    return reply.type("text/plain; version=0.0.4").send(`${lines.join("\n")}\n`);
  });
  return app;
}
