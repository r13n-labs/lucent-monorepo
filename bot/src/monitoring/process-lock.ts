import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";

/** SQLite's OS lock is released on a crash. Container restarts can reuse both
 * hostname and PID, so a persisted PID file cannot establish process identity. */
export class MonitoringProcessLock {
  #database: Database.Database | null = null;
  constructor(private readonly dataPath: string) {}

  acquire(): void {
    if (this.#database) throw new Error("Monitoring writer lock is already held");
    const path = `${this.dataPath}.writer-lock.sqlite`;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const database = new Database(path, { timeout: 0 });
    try {
      chmodSync(path, 0o600);
      database.exec("CREATE TABLE IF NOT EXISTS writer_lock (id INTEGER PRIMARY KEY)");
      database.exec("BEGIN IMMEDIATE");
      this.#database = database;
    } catch {
      database.close();
      throw new Error("Monitoring writer lock is unavailable; another monitor may be running");
    }
  }

  release(): void {
    const database = this.#database;
    this.#database = null;
    if (!database) return;
    try {
      database.exec("ROLLBACK");
    } finally {
      database.close();
    }
  }
}
