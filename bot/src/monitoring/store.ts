import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";

import type { Check, Collection, MonitoringConfig, Notification } from "./types.js";

export type Incident = {
  key: string;
  check: Check;
  openedAt: string;
  notified: boolean;
  lastNotifiedAt: string | null;
  healthySince: string | null;
  healthySamples: number;
  lastEvidence: string | null;
};
export type OutboxRow = {
  id: string;
  state: "pending" | "sending" | "sent" | "uncertain";
  notification: Notification;
  attempts: number;
  nextAttemptAt: string;
  receipt: string | null;
  target: string | null;
};
type Encoded = { key: string; value: string };

/** The database and every event checkpoint belong to one explicit monitoring scope. */
export function monitoringIdentity(config: MonitoringConfig): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        manifest: config.deployment.manifestFingerprint,
        network: config.deployment.networkPassphrase,
        graphql: config.graphqlUrl,
        indexer: config.indexerFingerprint,
        accounts: [...config.watchedAccounts].sort(),
        bots: config.bots,
        rpc: config.deployment.rpcUrls,
        horizon: config.deployment.horizonUrl,
        startLedger: config.eventStartLedger,
      }),
    )
    .digest("hex");
}

export class MonitoringStore {
  readonly db: Database.Database;
  constructor(path: string, identity?: string, readonly = false) {
    if (!readonly && path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { readonly, fileMustExist: readonly });
    this.db.pragma("busy_timeout = 5000");
    if (readonly) {
      if (identity && this.#get<string>("meta", "identity") !== identity) {
        this.db.close();
        throw new Error("Monitoring scope changed; use a separate MONITOR_DATA_PATH");
      }
      return;
    }
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checks (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS incidents (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checkpoints (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS outbox_delivery ON outbox(json_extract(value, '$.state'), json_extract(value, '$.nextAttemptAt'));
    `);
    const existing = this.#get<string>("meta", "identity");
    if (existing && existing !== identity) {
      this.db.close();
      throw new Error(
        "Monitoring scope changed; use a separate MONITOR_DATA_PATH and preserve the old database",
      );
    }
    if (!existing) this.#set("meta", "identity", identity ?? "test");
    // A crash after intent persistence cannot establish whether Telegram accepted the request.
    this.db
      .prepare(
        "UPDATE outbox SET value = json_set(value, '$.state', 'uncertain') WHERE json_extract(value, '$.state') = 'sending'",
      )
      .run();
  }

  #get<T>(table: string, key: string): T | null {
    const row = this.db.prepare(`SELECT value FROM ${table} WHERE key = ?`).get(key) as
      | { value: string }
      | undefined;
    return row ? (JSON.parse(row.value) as T) : null;
  }
  #set(table: string, key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO ${table}(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      )
      .run(key, JSON.stringify(value));
  }
  #list<T>(table: string): T[] {
    return (
      this.db.prepare(`SELECT value FROM ${table} ORDER BY rowid`).all() as { value: string }[]
    ).map((row) => JSON.parse(row.value) as T);
  }
  checkpoints(): Record<string, string> {
    return Object.fromEntries(
      (this.db.prepare("SELECT key,value FROM checkpoints").all() as Encoded[]).map((row) => [
        row.key,
        JSON.parse(row.value) as string,
      ]),
    );
  }
  checks(): Check[] {
    return this.#list<Check>("checks");
  }
  incidents(): Incident[] {
    return this.#list<Incident>("incidents");
  }
  events(limit = 100): Collection["events"] {
    return (
      this.db.prepare("SELECT value FROM events ORDER BY rowid DESC LIMIT ?").all(limit) as {
        value: string;
      }[]
    ).map((row) => JSON.parse(row.value) as Collection["events"][number]);
  }
  outbox(state: OutboxRow["state"] | null = null, limit = 100, offset = 0): OutboxRow[] {
    const query =
      state === null
        ? this.db
            .prepare("SELECT value FROM outbox ORDER BY rowid LIMIT ? OFFSET ?")
            .all(limit, offset)
        : this.db
            .prepare(
              "SELECT value FROM outbox WHERE json_extract(value, '$.state') = ? ORDER BY rowid LIMIT ? OFFSET ?",
            )
            .all(state, limit, offset);
    return (query as { value: string }[]).map((row) => JSON.parse(row.value) as OutboxRow);
  }
  outboxCounts(): Record<OutboxRow["state"], number> {
    const counts = { pending: 0, sending: 0, sent: 0, uncertain: 0 };
    for (const row of this.db
      .prepare(
        "SELECT json_extract(value, '$.state') AS state, count(*) AS count FROM outbox GROUP BY json_extract(value, '$.state')",
      )
      .all() as { state: OutboxRow["state"]; count: number }[])
      counts[row.state] = row.count;
    return counts;
  }
  pendingDeliveries(now: Date): OutboxRow[] {
    return (
      this.db
        .prepare(
          "SELECT value FROM outbox WHERE json_extract(value, '$.state') = 'pending' AND json_extract(value, '$.nextAttemptAt') <= ? ORDER BY rowid LIMIT 10",
        )
        .all(now.toISOString()) as { value: string }[]
    ).map((row) => JSON.parse(row.value) as OutboxRow);
  }
  hasStaleDelivery(cutoff: Date): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM outbox WHERE json_extract(value, '$.state') = 'pending' AND json_extract(value, '$.notification.createdAt') < ? LIMIT 1",
        )
        .get(cutoff.toISOString()),
    );
  }
  deliveryEnabled(): boolean {
    return this.#get<boolean>("meta", "deliveryEnabled") ?? false;
  }
  setDeliveryEnabled(enabled: boolean): void {
    this.#set("meta", "deliveryEnabled", enabled);
  }
  lastCycleAt(): string | null {
    return this.#get<string>("meta", "lastCycleAt");
  }

  #queue(notification: Notification): void {
    const row: OutboxRow = {
      id: notification.id,
      state: "pending",
      notification,
      attempts: 0,
      nextAttemptAt: notification.createdAt,
      receipt: null,
      target: null,
    };
    this.#set("outbox", row.id, row);
  }

  ingest(
    collection: Collection,
    config: Pick<MonitoringConfig, "warningDwellMs" | "recoveryDwellMs" | "reminderMs">,
    now: Date,
  ): void {
    const timestamp = now.toISOString();
    this.db.transaction(() => {
      for (const check of collection.checks) {
        this.#set("checks", check.key, check);
        if (check.notify === false) continue;
        let incident = this.#get<Incident>("incidents", check.key);
        if (check.status === "ok") {
          if (!incident) continue;
          const distinct = check.evidence !== incident.lastEvidence;
          if (distinct) {
            incident.healthySince ??= timestamp;
            incident.healthySamples++;
            incident.lastEvidence = check.evidence;
          }
          if (
            distinct &&
            incident.healthySamples >= 2 &&
            now.getTime() - Date.parse(incident.healthySince!) >= config.recoveryDwellMs
          ) {
            if (incident.notified)
              this.#queue({
                id: randomUUID(),
                kind: "recovery",
                category: check.category,
                severity: "info",
                summary: `Recovered: ${check.summary}`,
                createdAt: timestamp,
                details: { ...check.details, check: check.key },
              });
            this.db.prepare("DELETE FROM incidents WHERE key = ?").run(check.key);
          } else this.#set("incidents", check.key, incident);
          continue;
        }
        const previousSeverity = incident?.check.status;
        incident ??= {
          key: check.key,
          check,
          openedAt: timestamp,
          notified: false,
          lastNotifiedAt: null,
          healthySince: null,
          healthySamples: 0,
          lastEvidence: null,
        };
        // Unknown evidence keeps an existing critical incident open at its prior severity.
        incident.check =
          check.status === "unknown" && incident.check.status === "critical"
            ? { ...check, status: "critical" }
            : check;
        incident.healthySince = null;
        incident.healthySamples = 0;
        incident.lastEvidence = check.evidence;
        const immediate = check.status === "critical";
        const due =
          immediate || now.getTime() - Date.parse(incident.openedAt) >= config.warningDwellMs;
        const escalated = immediate && previousSeverity !== "critical";
        const reminder =
          incident.lastNotifiedAt !== null &&
          now.getTime() - Date.parse(incident.lastNotifiedAt) >= config.reminderMs;
        if (due && (!incident.notified || escalated || reminder)) {
          this.#queue({
            id: randomUUID(),
            kind: "incident",
            category: check.category,
            severity: incident.check.status === "critical" ? "critical" : "warning",
            summary: check.summary,
            createdAt: timestamp,
            details: { ...check.details, check: check.key, evidenceStatus: check.status },
          });
          incident.notified = true;
          incident.lastNotifiedAt = timestamp;
        }
        this.#set("incidents", check.key, incident);
      }
      for (const event of collection.events) {
        const result = this.db
          .prepare("INSERT OR IGNORE INTO events(key,value) VALUES(?,?)")
          .run(event.id, JSON.stringify(event));
        if (result.changes)
          this.#queue({
            id: `event:${event.id}`,
            kind: "event",
            category: event.category,
            severity: event.severity,
            summary: event.summary,
            createdAt: timestamp,
            details: { ...event.details, observedAt: event.observedAt },
          });
      }
      for (const [key, value] of Object.entries(collection.checkpoints))
        this.#set("checkpoints", key, value);
      this.#set("meta", "lastCycleAt", timestamp);
    })();
  }

  updateDelivery(id: string, change: Partial<Omit<OutboxRow, "id" | "notification">>): void {
    const row = this.#get<OutboxRow>("outbox", id);
    if (!row) throw new Error("Unknown notification ID");
    this.#set("outbox", id, { ...row, ...change });
  }
  resolveDelivery(id: string, outcome: "sent" | "retry", now: Date): void {
    const row = this.#get<OutboxRow>("outbox", id);
    if (!row || row.state !== "uncertain")
      throw new Error("Only uncertain deliveries can be reconciled");
    this.updateDelivery(id, {
      state: outcome === "sent" ? "sent" : "pending",
      nextAttemptAt: now.toISOString(),
      receipt: `operator:${outcome}:${now.toISOString()}`,
    });
  }
  close(): void {
    this.db.close();
  }
}
