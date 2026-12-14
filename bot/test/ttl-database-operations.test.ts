import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { loadDeploymentManifest } from "../src/shared/config/deployment-loader.js";
import { TtlSqliteStore } from "../src/ttl/storage/sqlite-store.js";

const deployment = loadDeploymentManifest(
  resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
  {
    environment: "testnet",
    rpcUrls: ["https://soroban-testnet.stellar.org"],
    submitRpcUrl: null,
    networkPassphrase: "Test SDF Network ; September 2015",
    horizonUrl: null,
  },
);

describe("TTL database operations", () => {
  it("creates and restores a byte-exact verified backup without overwriting", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-ttl-backup-"));
    const databasePath = join(directory, "live.sqlite");
    const backupPath = join(directory, "backups", "backup.sqlite");
    const restoredPath = join(directory, "restored.sqlite");
    const store = new TtlSqliteStore(databasePath);
    store.initialize(deployment);
    store.bindControlPolicy("ab".repeat(32));
    store.setPaused(false, "ab".repeat(32));

    const backup = await store.backup(backupPath);
    expect(backup).toMatchObject({ identityRows: 1, controlRows: 1, quickCheck: "ok" });
    expect(backup.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(backup.bytes).toBeGreaterThan(0);
    const restored = await TtlSqliteStore.restoreVerifiedBackup(backupPath, restoredPath);
    expect(restored.sha256).toBe(backup.sha256);
    expect(TtlSqliteStore.verifyFile(restoredPath)).toMatchObject({ quickCheck: "ok" });
    await expect(store.backup(backupPath)).rejects.toThrow(/already exists/);
    await expect(TtlSqliteStore.restoreVerifiedBackup(backupPath, restoredPath)).rejects.toThrow(
      /already exists/,
    );
    store.close();
  });

  it("rejects database files readable by group or others", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-ttl-permissions-"));
    const databasePath = join(directory, "live.sqlite");
    const store = new TtlSqliteStore(databasePath);
    store.initialize(deployment);
    store.close();
    chmodSync(databasePath, 0o644);
    expect(() => TtlSqliteStore.verifyFile(databasePath)).toThrow(/permissions/);
  });
});
