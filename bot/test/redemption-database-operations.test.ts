import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { RedemptionSqliteStore } from "../src/redemption/storage/sqlite-store.js";

const directories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "lucent-redemption-database-"));
  directories.push(directory);
  return directory;
}

function createPopulatedStore(path: string): RedemptionSqliteStore {
  const store = new RedemptionSqliteStore(path);
  store.create({
    id: "backup-attempt",
    networkFingerprint: "network",
    sourceAccount: "source",
    amount: 10_000_000n,
    maximumFee: 50_000_000n,
    preflight: { observedLedger: "123" },
  });
  return store;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("redemption database operations", () => {
  it("creates and restores an exact verified backup without overwriting files", async () => {
    const directory = temporaryDirectory();
    const livePath = join(directory, "live.sqlite");
    const backupPath = join(directory, "backups", "backup.sqlite");
    const restoredPath = join(directory, "restored", "state.sqlite");
    const store = createPopulatedStore(livePath);

    expect(store.verifyIntegrity()).toMatchObject({ integrity: "ok", attempts: 1 });
    const backup = await store.backup(backupPath);
    expect(backup).toMatchObject({
      path: backupPath,
      integrity: "ok",
      attempts: 1,
      controlRows: 1,
    });
    expect(backup.bytes).toBeGreaterThan(0);
    expect(backup.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(() => RedemptionSqliteStore.verifyFile(backupPath)).not.toThrow();

    const restored = await RedemptionSqliteStore.restoreVerifiedBackup(backupPath, restoredPath);
    expect(restored.sha256).toBe(backup.sha256);
    expect(restored.bytes).toBe(backup.bytes);
    const reopened = new RedemptionSqliteStore(restoredPath);
    expect(reopened.get("backup-attempt")?.amount).toBe(10_000_000n);
    reopened.close();

    await expect(store.backup(backupPath)).rejects.toThrow(/already exists/);
    await expect(
      RedemptionSqliteStore.restoreVerifiedBackup(backupPath, restoredPath),
    ).rejects.toThrow(/already exists/);
    store.close();
  });

  it("rejects semantic corruption before restore and leaves no destination", async () => {
    const directory = temporaryDirectory();
    const livePath = join(directory, "live.sqlite");
    const backupPath = join(directory, "backup.sqlite");
    const restoredPath = join(directory, "restored.sqlite");
    const store = createPopulatedStore(livePath);
    await store.backup(backupPath);
    store.close();

    const database = new Database(backupPath);
    database
      .prepare("UPDATE redemption_attempts SET amount = ? WHERE id = ?")
      .run("not-an-integer", "backup-attempt");
    database.close();

    expect(() => RedemptionSqliteStore.verifyFile(backupPath)).toThrow();
    await expect(
      RedemptionSqliteStore.restoreVerifiedBackup(backupPath, restoredPath),
    ).rejects.toThrow();
    expect(existsSync(restoredPath)).toBe(false);
  });

  it("rejects database files readable by group or other users", async () => {
    const directory = temporaryDirectory();
    const livePath = join(directory, "live.sqlite");
    const backupPath = join(directory, "backup.sqlite");
    const store = createPopulatedStore(livePath);
    await store.backup(backupPath);
    store.close();

    chmodSync(backupPath, 0o644);
    expect(() => RedemptionSqliteStore.verifyFile(backupPath)).toThrow(/permissions/);
  });
});
