import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { ProcessLock } from "../src/shared/storage/process-lock.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("execution process lock", () => {
  it("prevents a second local process owner and permits acquisition after release", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-lock-test-"));
    directories.push(directory);
    const database = join(directory, "state.sqlite");
    const first = new ProcessLock(database, "first");
    const second = new ProcessLock(database, "second");
    first.acquire();
    expect(() => second.acquire()).toThrow(/held by pid/);
    first.release();
    expect(() => second.acquire()).not.toThrow();
    second.release();
  });

  it("uses one lock identity for equivalent relative path spellings", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-lock-test-"));
    directories.push(directory);
    const canonical = join(directory, "state.sqlite");
    const equivalent = join(directory, "unused", "..", "state.sqlite");
    const first = new ProcessLock(canonical, "first");
    const second = new ProcessLock(equivalent, "second");
    first.acquire();
    expect(() => second.acquire()).toThrow(/held by pid/);
    first.release();
  });

  it("recovers a lock left by a dead local process", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-lock-test-"));
    directories.push(directory);
    const database = join(directory, "state.sqlite");
    writeFileSync(
      `${database}.lock`,
      JSON.stringify({
        pid: 2_147_483_647,
        hostname: hostname(),
        instanceId: "dead",
        createdAt: new Date(0).toISOString(),
      }),
      { mode: 0o600 },
    );
    const recovered = new ProcessLock(database, "recovered");
    expect(() => recovered.acquire()).not.toThrow();
    recovered.release();
  });
  it("allows only one concurrent stale-lock owner across real processes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-lock-race-"));
    directories.push(directory);
    const database = join(directory, "state.sqlite");
    writeFileSync(
      `${database}.lock`,
      JSON.stringify({
        pid: 2_147_483_647,
        hostname: hostname(),
        instanceId: "dead",
        createdAt: new Date(0).toISOString(),
      }),
      { mode: 0o600 },
    );
    const children = Array.from({ length: 6 }, () =>
      fork(
        fileURLToPath(new URL("./fixtures/process-lock-child.ts", import.meta.url)),
        [database],
        { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] },
      ),
    );
    try {
      await Promise.all(
        children.map(
          (child) =>
            new Promise<void>((resolve, reject) => {
              child.once("message", () => resolve());
              child.once("error", reject);
              child.once("exit", () => reject(new Error("child exited before readiness")));
            }),
        ),
      );
      const results = await Promise.all(
        children.map(
          (child) =>
            new Promise<boolean>((resolve, reject) => {
              child.once("message", (message) =>
                resolve((message as { acquired: boolean }).acquired),
              );
              child.once("error", reject);
              child.send("acquire");
            }),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      const winner = children[results.indexOf(true)]!;
      expect(JSON.parse(readFileSync(`${database}.lock`, "utf8")).pid).toBe(winner.pid);
    } finally {
      await Promise.all(
        children.map(
          (child) =>
            new Promise<void>((resolve) => {
              child.once("exit", () => resolve());
              child.send("release");
            }),
        ),
      );
    }
  }, 15_000);

  it("fails closed on an interrupted acquisition guard without deleting the lock", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-lock-guard-"));
    directories.push(directory);
    const database = join(directory, "state.sqlite");
    writeFileSync(`${database}.lock`, "unchanged");
    mkdirSync(`${database}.lock.acquiring`);
    expect(() => new ProcessLock(database, "contender").acquire()).toThrow(
      `acquisition guard exists: ${database}.lock.acquiring`,
    );
    expect(() => new ProcessLock(database, "contender").acquire()).toThrow(
      `deleting the stale directory: ${database}.lock.acquiring`,
    );
    expect(readFileSync(`${database}.lock`, "utf8")).toBe("unchanged");
  });
});
