import { randomUUID } from "node:crypto";

import { RedemptionSqliteStore } from "../redemption/storage/sqlite-store.js";
import { ProcessLock } from "../shared/storage/process-lock.js";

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

function writeReport(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function backup(): Promise<void> {
  const databasePath = requiredOption("--file");
  const outputPath = requiredOption("--output");
  const lock = new ProcessLock(databasePath, randomUUID());
  let store: RedemptionSqliteStore | null = null;
  try {
    lock.acquire();
    store = new RedemptionSqliteStore(databasePath);
    writeReport(await store.backup(outputPath));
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
    writeReport(await RedemptionSqliteStore.restoreVerifiedBackup(backupPath, outputPath));
  } finally {
    lock.release();
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "verify") {
    writeReport(RedemptionSqliteStore.verifyFile(requiredOption("--file")));
    return;
  }
  if (command === "backup") {
    await backup();
    return;
  }
  if (command === "restore") {
    await restore();
    return;
  }
  throw new Error(
    "usage: redemption-database <verify|backup|restore> --file <path> [--output <new-path>]",
  );
}

void main().catch((error) => {
  process.stderr.write(
    `redemption database operation failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
