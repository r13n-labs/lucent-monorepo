import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

it.each(["SIGINT", "SIGTERM"] as const)(
  "forwards %s to the worker so it can stop cleanly",
  async (signal) => {
    const directory = mkdtempSync(join(tmpdir(), "atomic-launcher-"));
    mkdirSync(join(directory, "src/entrypoints"), { recursive: true });
    symlinkSync(resolve("node_modules"), join(directory, "node_modules"), "dir");
    writeFileSync(join(directory, "test.env"), "");
    // A public-address-only CLI stand-in: this test must never request a signing secret.
    const stellar = join(directory, "stellar-test");
    writeFileSync(
      stellar,
      '#!/bin/sh\nif [ "$1" = "keys" ] && [ "$2" = "address" ]; then\n echo GC6ES6MA2TDU3T2KVYPXGBTF3LE3KZQ4RYY2UZCEHRRRZ2MIANBUCKWR\nelse\n exit 99\nfi\n',
      { mode: 0o700 },
    );
    writeFileSync(
      join(directory, "src/entrypoints/redemption-atomic.ts"),
      `
    process.on("SIGINT", () => { console.log("worker-stopped"); process.exit(0); });
    process.on("SIGTERM", () => { console.log("worker-stopped"); process.exit(0); });
    console.log("worker-ready");
    setInterval(() => {}, 1000);
  `,
    );
    const child = spawn(
      process.execPath,
      ["--import", "tsx", resolve("scripts/run-redemption-atomic-testnet.ts"), "--watch"],
      {
        cwd: directory,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          STELLAR_BIN: stellar,
          REDEMPTION_ENV_FILE: "test.env",
          REDEMPTION_ATOMIC_APPLY: "false",
        },
      },
    );
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      errors += chunk.toString();
    });
    try {
      const closed = once(child, "close");
      const ready = new Promise<void>((resolveReady, reject) => {
        child.stdout.on("data", () => {
          if (output.includes("worker-ready")) resolveReady();
        });
        child.once("error", reject);
        child.once("close", () => reject(new Error(`worker exited before readiness: ${errors}`)));
      });
      await ready;
      child.kill(signal);
      expect(await closed).toEqual([0, null]);
      expect(output).toContain("worker-stopped");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
