import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";

type LockRecord = {
  pid: number;
  hostname: string;
  instanceId: string;
  createdAt: string;
};

function isLiveLocalProcess(record: LockRecord): boolean {
  if (record.hostname !== hostname()) return true;
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class ProcessLock {
  readonly path: string;
  #held = false;

  constructor(
    databasePath: string,
    private readonly instanceId: string,
  ) {
    this.path = `${resolve(databasePath)}.lock`;
  }

  acquire(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    // Serialize *all* creators, including stale-lock takeover. Comparing an
    // inode and then unlinking, or renaming without this guard, still lets a
    // second starter remove the first starter's newly acquired lock.
    const guard = `${this.path}.acquiring`;
    try {
      mkdirSync(guard, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error(
        `execution process lock acquisition guard exists: ${guard}. An acquisition may be running, or this directory may be stale after a crash. Stop every process using this database and verify no acquisition is running before deleting the stale directory: ${guard}`,
      );
    }
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const fd = openSync(this.path, "wx", 0o600);
          try {
            const record: LockRecord = {
              pid: process.pid,
              hostname: hostname(),
              instanceId: this.instanceId,
              createdAt: new Date().toISOString(),
            };
            writeFileSync(fd, JSON.stringify(record), { encoding: "utf8" });
          } finally {
            closeSync(fd);
          }
          this.#held = true;
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "EEXIST") throw error;
          let existing: LockRecord;
          try {
            existing = JSON.parse(readFileSync(this.path, "utf8")) as LockRecord;
          } catch {
            throw new Error(`execution process lock is unreadable: ${this.path}`);
          }
          if (
            !Number.isInteger(existing.pid) ||
            existing.pid <= 0 ||
            typeof existing.hostname !== "string" ||
            typeof existing.instanceId !== "string"
          ) {
            throw new Error(`execution process lock is unreadable: ${this.path}`);
          }
          if (isLiveLocalProcess(existing)) {
            throw new Error(
              `execution process lock is held by pid ${existing.pid} on ${existing.hostname}`,
            );
          }
          unlinkSync(this.path);
        }
      }
      throw new Error(`could not acquire execution process lock: ${this.path}`);
    } finally {
      rmdirSync(guard);
    }
  }

  release(): void {
    if (!this.#held) return;
    let existing: LockRecord | null = null;
    try {
      existing = JSON.parse(readFileSync(this.path, "utf8")) as LockRecord;
    } catch {
      // Do not remove a lock whose ownership can no longer be proven.
    }
    if (existing?.instanceId === this.instanceId) unlinkSync(this.path);
    this.#held = false;
  }
}
