import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { expect, it } from "vitest";

import { MonitoringProcessLock } from "../src/monitoring/process-lock.js";

it("excludes a second writer and releases the OS lock after an abrupt process death", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lucent-writer-lock-"));
  const path = join(directory, "monitor.sqlite");
  const module = pathToFileURL(resolve("src/monitoring/process-lock.ts")).href;
  const source = `import { MonitoringProcessLock } from ${JSON.stringify(module)}; globalThis.monitoringLock = new MonitoringProcessLock(${JSON.stringify(path)}); globalThis.monitoringLock.acquire(); process.send({ locked: true }); setInterval(() => {}, 1000);`;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", source],
    { stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  const exited = once(child, "exit");
  const lock = new MonitoringProcessLock(path);
  try {
    const [message] = await Promise.race([
      once(child, "message"),
      exited.then(() => {
        throw new Error("Lock subprocess exited early");
      }),
    ]);
    expect(message).toEqual({ locked: true });
    expect(() => lock.acquire()).toThrow("writer lock is unavailable");
    child.kill("SIGKILL");
    await exited;
    expect(() => lock.acquire()).not.toThrow();
    expect(() => new MonitoringProcessLock(path).acquire()).toThrow("writer lock is unavailable");
    lock.release();
    const next = new MonitoringProcessLock(path);
    next.acquire();
    next.release();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    lock.release();
    rmSync(directory, { recursive: true, force: true });
  }
});
