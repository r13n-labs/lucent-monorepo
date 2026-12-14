import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { loadMonitoringConfig } from "../monitoring/config.js";
import { drainOutbox } from "../monitoring/delivery.js";
import { MonitoringProcessLock } from "../monitoring/process-lock.js";
import { buildMonitoringApi, collectMonitoring, monitorStatus } from "../monitoring/service.js";
import { MonitoringStore, monitoringIdentity } from "../monitoring/store.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const mode = args[0];
  if (mode === "--status") {
    if (args.length !== 1) throw new Error("Unexpected status arguments");
    const store = new MonitoringStore(
      resolve(process.env.MONITOR_DATA_PATH ?? "./data/internal-monitoring.sqlite"),
      undefined,
      true,
    );
    try {
      const interval = Number(process.env.MONITOR_POLL_INTERVAL_MS ?? 30000);
      const age = Number(process.env.MONITOR_MAX_OBSERVATION_AGE_MS ?? 300000);
      if (!Number.isFinite(interval) || !Number.isFinite(age) || interval < 1000 || age < 1000)
        throw new Error("Invalid snapshot freshness settings");
      console.log(JSON.stringify(monitorStatus(store, Math.max(interval * 3, age)), null, 2));
    } finally {
      store.close();
    }
    return;
  }
  const config = loadMonitoringConfig();
  const identity = monitoringIdentity(config);
  if (mode === "--check") {
    if (args.length !== 1) throw new Error("Unexpected check arguments");
    let checkpoints: Record<string, string> = {};
    if (existsSync(config.dataPath)) {
      const saved = new MonitoringStore(config.dataPath, identity, true);
      try {
        checkpoints = saved.checkpoints();
      } finally {
        saved.close();
      }
    }
    const result = await collectMonitoring(config, checkpoints);
    console.log(
      JSON.stringify(
        { mode: "read-only-check", generatedAt: new Date().toISOString(), ...result },
        null,
        2,
      ),
    );
    process.exitCode = result.checks.every((check) => check.status === "ok") ? 0 : 2;
    return;
  }
  if (mode !== undefined && mode !== "--resolve")
    throw new Error("Use --check, --status, --resolve, or no arguments for the daemon");
  const lock = new MonitoringProcessLock(config.dataPath);
  lock.acquire();
  let store: MonitoringStore | undefined;
  try {
    store = new MonitoringStore(config.dataPath, identity);
    if (mode === "--resolve") {
      const idIndex = args.indexOf("--id"),
        outcomeIndex = args.indexOf("--outcome");
      const id = idIndex < 0 ? undefined : args[idIndex + 1],
        outcome = outcomeIndex < 0 ? undefined : args[outcomeIndex + 1];
      if (!id || (outcome !== "sent" && outcome !== "retry") || args.length !== 5)
        throw new Error("Use --resolve --id <notification-id> --outcome sent|retry");
      store.resolveDelivery(id, outcome, new Date());
      console.log(JSON.stringify({ id, outcome }));
      return;
    }
    const api = buildMonitoringApi(store, config);
    store.setDeliveryEnabled(config.telegram !== null);
    let stopped = false;
    let wake: (() => void) | undefined;
    const stop = () => {
      stopped = true;
      wake?.();
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    await api.listen({ host: config.host, port: config.port });
    console.log(
      JSON.stringify({
        component: "lucent-monitor",
        status: "started",
        port: config.port,
        deliveryEnabled: config.telegram !== null,
      }),
    );
    try {
      while (!stopped) {
        try {
          const collection = await collectMonitoring(config, store.checkpoints());
          store.ingest(collection, config, new Date());
          if (!stopped) await drainOutbox(store, config);
          const status = monitorStatus(
            store,
            Math.max(config.pollIntervalMs * 3, config.maxObservationAgeMs),
            new Date(),
            config.telegram !== null,
          );
          console.log(
            JSON.stringify({
              component: "lucent-monitor",
              status: status.status,
              checks: status.checks.length,
              incidents: status.incidents.length,
              outbox: status.outbox,
            }),
          );
        } catch {
          // Collection/DB failure never advances event checkpoints or marks the monitor fresh.
          console.error(
            JSON.stringify({
              component: "lucent-monitor",
              status: "cycle-failed",
              message: "Monitoring cycle failed; inspect source status and database availability",
            }),
          );
        }
        if (!stopped)
          await new Promise<void>((done) => {
            const timer = setTimeout(done, config.pollIntervalMs);
            wake = () => {
              clearTimeout(timer);
              done();
            };
          });
      }
    } finally {
      await api.close();
      process.removeListener("SIGTERM", stop);
      process.removeListener("SIGINT", stop);
    }
  } finally {
    store?.close();
    lock.release();
  }
}

main().catch(() => {
  // Validation libraries and transport errors can echo env values; never print raw errors.
  console.error(
    "Lucent monitor could not start. Check configuration, database scope, and process lock; see docs/internal-monitoring-runbook.md.",
  );
  process.exitCode = 1;
});
