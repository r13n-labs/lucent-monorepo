import { randomUUID } from "node:crypto";

import { ProcessLock } from "../shared/storage/process-lock.js";
import { TtlSqliteStore } from "../ttl/storage/sqlite-store.js";

function option(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index === -1) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function requiredOption(name: string): string {
  const value = option(name);
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function report(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function backup(): Promise<void> {
  const databasePath = requiredOption("--file");
  const outputPath = requiredOption("--output");
  const lock = new ProcessLock(databasePath, randomUUID());
  let store: TtlSqliteStore | null = null;
  try {
    lock.acquire();
    store = new TtlSqliteStore(databasePath);
    report(await store.backup(outputPath));
  } finally {
    try {
      store?.close();
    } finally {
      lock.release();
    }
  }
}

async function restore(): Promise<void> {
  const backupPath = requiredOption("--file");
  const outputPath = requiredOption("--output");
  const lock = new ProcessLock(outputPath, randomUUID());
  try {
    lock.acquire();
    report(await TtlSqliteStore.restoreVerifiedBackup(backupPath, outputPath));
  } finally {
    lock.release();
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "verify") {
    report(TtlSqliteStore.verifyFile(requiredOption("--file")));
    return;
  }
  if (command === "backup") return backup();
  if (command === "restore") return restore();
  throw new Error(
    "usage: ttl-database <verify|backup|restore> --file <path> [--output <new-path>]",
  );
}

void main().catch((error) => {
  process.stderr.write(
    `TTL database operation failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
