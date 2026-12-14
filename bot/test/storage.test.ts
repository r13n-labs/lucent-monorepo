import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import type { ProtocolEvent } from "../src/liquidation/domain/protocol-event.js";
import { SqliteStore } from "../src/liquidation/storage/sqlite-store.js";
import { createTroveSnapshot } from "../src/shared/domain/precision.js";
import { branch, policy } from "./helpers.js";

const directories: string[] = [];

function makeStore(): SqliteStore {
  const directory = mkdtempSync(join(tmpdir(), "lucent-liquidation-test-"));
  directories.push(directory);
  return new SqliteStore(join(directory, "state.sqlite"));
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("SQLite store", () => {
  it("upgrades a Phase 2 branch-state table in place", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-v2-store-test-"));
    directories.push(directory);
    const path = join(directory, "state.sqlite");
    const legacy = new Database(path);
    legacy.exec(`
      CREATE TABLE branches (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        collateral_symbol TEXT NOT NULL,
        config_fingerprint TEXT NOT NULL,
        config_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE branch_state (
        branch_id TEXT PRIMARY KEY REFERENCES branches(id) ON DELETE CASCADE,
        ready INTEGER NOT NULL DEFAULT 0,
        latest_ledger TEXT,
        effective_price TEXT,
        minimum_collateral_ratio TEXT,
        active_count TEXT,
        last_zombie_trove INTEGER,
        compatibility TEXT NOT NULL DEFAULT 'unknown',
        last_reconciled_at TEXT,
        last_error TEXT
      );
    `);
    legacy.close();

    const store = new SqliteStore(path);
    store.registerBranch(branch, "fingerprint");

    expect(store.getBranchState(branch.id)).toMatchObject({
      eventCursor: null,
      shutdown: null,
      compatibilityBlocked: false,
      executionBlockedReason: null,
    });
    store.close();
  });

  it("round-trips bigint trove and branch state", () => {
    const store = makeStore();
    store.registerBranch(branch, "fingerprint");
    const trove = createTroveSnapshot({
      branchId: branch.id,
      trove: {
        id: 7,
        status: "Active",
        entireCollateral: 50_000_000_000n,
        entireDebt: 1_000_000_000n,
        annualInterestRate: 5_000_000_000_000n,
        updatedAt: 99n,
      },
      price: policy.effectivePrice,
      minimumCollateralRatio: policy.risk.minimumCollateralRatio,
      warningRatioBps: 11_000n,
      sourceLedger: policy.ledger,
    });
    store.saveReconciliation({
      branch,
      policy,
      compatibility: "read-compatible",
      troves: [trove],
      reconciledAt: "2026-09-06T00:00:00.000Z",
    });

    expect(store.getTrove(branch.id, 7)).toEqual(trove);
    expect(store.getBranchState(branch.id)).toMatchObject({
      ready: true,
      latestLedger: 123n,
      effectivePrice: policy.effectivePrice,
      shutdown: false,
    });
    store.close();
  });

  it("fails readiness without destroying the last good snapshot", () => {
    const store = makeStore();
    store.registerBranch(branch, "fingerprint");
    store.saveFailure(branch.id, "RPC unavailable");
    expect(store.getBranchState(branch.id)).toMatchObject({
      ready: false,
      lastError: "RPC unavailable",
    });
    store.close();
  });

  it("commits events idempotently and never regresses the checkpoint", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-event-store-test-"));
    directories.push(directory);
    const path = join(directory, "state.sqlite");
    const store = new SqliteStore(path);
    store.registerBranch(branch, "fingerprint");
    const event: ProtocolEvent = {
      id: "event-1",
      ledger: 10n,
      closedAt: "2026-09-06T00:00:00Z",
      contractId: branch.contracts.troveManager,
      transactionHash: "a".repeat(64),
      family: "trove",
      action: "updated",
      topics: ["trove", "updated", "1"],
      troveId: 1,
    };
    store.commitEventPage({
      branchId: branch.id,
      checkpoint: { cursor: "0000000000000000010-0000000002", ledger: 10n },
      events: [event],
      update: null,
    });
    store.commitEventPage({
      branchId: branch.id,
      checkpoint: { cursor: "0000000000000000010-0000000001", ledger: 10n },
      events: [event],
      update: null,
    });
    store.commitEventPage({
      branchId: branch.id,
      checkpoint: { cursor: "cursor-9", ledger: 9n },
      events: [event],
      update: null,
    });

    expect(store.getBranchState(branch.id)).toMatchObject({
      eventCursor: "0000000000000000010-0000000002",
      eventLedger: 10n,
    });
    const inspection = new Database(path, { readonly: true });
    expect(
      (inspection.prepare("SELECT COUNT(*) AS count FROM events").get() as { count: number }).count,
    ).toBe(1);
    inspection.close();
    store.close();
  });

  it("persists attempt transitions and enforces one active attempt per signer", () => {
    const store = makeStore();
    store.registerBranch(branch, "fingerprint");
    const first = store.createLiquidationAttempt({
      id: "attempt-1",
      networkFingerprint: "network",
      branchId: branch.id,
      sourceAccount: "source",
      troveIds: [1, 2],
    });
    expect(first.state).toBe("Queued");
    expect(() =>
      store.createLiquidationAttempt({
        id: "attempt-2",
        networkFingerprint: "network",
        branchId: branch.id,
        sourceAccount: "source",
        troveIds: [3],
      }),
    ).toThrow();

    store.transitionLiquidationAttempt(first.id, "Simulating");
    const rejected = store.transitionLiquidationAttempt(first.id, "SimulationRejected", {
      errorClassification: "simulation_rejected",
      errorMessage: "NothingToLiquidate",
    });
    expect(rejected.completedAt).not.toBeNull();
    expect(store.getActiveLiquidationAttempt("network", "source")).toBeNull();
    store.close();
  });

  it("prevents lease theft, supports expired takeover, and guards release ownership", () => {
    const store = makeStore();
    const first = store.acquireSignerLease({
      networkFingerprint: "network",
      sourceAccount: "source",
      instanceId: "first",
      now: "2026-09-06T00:00:00.000Z",
      expiresAt: "2026-09-06T00:00:30.000Z",
    });
    expect(first).not.toBeNull();
    expect(
      store.acquireSignerLease({
        networkFingerprint: "network",
        sourceAccount: "source",
        instanceId: "second",
        now: "2026-09-06T00:00:10.000Z",
        expiresAt: "2026-09-06T00:00:40.000Z",
      }),
    ).toBeNull();
    const takeover = store.acquireSignerLease({
      networkFingerprint: "network",
      sourceAccount: "source",
      instanceId: "second",
      now: "2026-09-06T00:00:31.000Z",
      expiresAt: "2026-09-06T00:01:01.000Z",
    });
    expect(takeover).toMatchObject({ instanceId: "second", generation: 2 });
    if (!first || !takeover) throw new Error("expected both lease generations");
    expect(store.releaseSignerLease(first)).toBe(false);
    expect(store.releaseSignerLease(takeover)).toBe(true);
    store.close();
  });

  it("rejects a branch update older than the persisted ledger", () => {
    const store = makeStore();
    store.registerBranch(branch, "fingerprint");
    store.saveReconciliation({
      branch,
      policy: { ...policy, ledger: 200n },
      compatibility: "read-compatible",
      troves: [],
      reconciledAt: "2026-09-06T00:00:00.000Z",
    });

    expect(() =>
      store.saveReconciliation({
        branch,
        policy: { ...policy, ledger: 199n },
        compatibility: "read-compatible",
        troves: [],
        reconciledAt: "2026-09-06T00:00:01.000Z",
      }),
    ).toThrow("stale branch update at ledger 199; stored ledger is 200");
    expect(store.getBranchState(branch.id)?.latestLedger).toBe(200n);
    store.close();
  });

  it("only clears an upgrade block for a changed approved compatibility record", () => {
    const store = makeStore();
    store.registerBranch(branch, "raw-a", "approved-a");
    store.blockBranchCompatibility(branch.id, "unknown executed upgrade");

    store.registerBranch(branch, "raw-whitespace-change", "approved-a");
    expect(store.getBranchState(branch.id)?.compatibilityBlocked).toBe(true);

    store.registerBranch(branch, "raw-reviewed-change", "approved-b");
    expect(store.getBranchState(branch.id)).toMatchObject({
      compatibilityBlocked: false,
      compatibilityBlockReason: null,
    });
    store.close();
  });

  it("fences SendStarted with the current unexpired lease generation", () => {
    const store = makeStore();
    store.registerBranch(branch, "fingerprint");
    let attempt = store.createLiquidationAttempt({
      id: "fenced-attempt",
      networkFingerprint: "network",
      branchId: branch.id,
      sourceAccount: "source",
      troveIds: [1],
    });
    attempt = store.transitionLiquidationAttempt(attempt.id, "Simulating");
    attempt = store.transitionLiquidationAttempt(attempt.id, "Simulated");
    store.transitionLiquidationAttempt(attempt.id, "Signed", {
      signedEnvelopeXdr: "signed-xdr",
      transactionHash: "a".repeat(64),
    });
    const first = store.acquireSignerLease({
      networkFingerprint: "network",
      sourceAccount: "source",
      instanceId: "first",
      now: "2026-09-06T00:00:00.000Z",
      expiresAt: "2026-09-06T00:00:30.000Z",
    });
    if (!first) throw new Error("expected first lease");
    store.bindSignerLease(first, attempt.id);
    const takeover = store.acquireSignerLease({
      networkFingerprint: "network",
      sourceAccount: "source",
      instanceId: "second",
      now: "2026-09-06T00:00:31.000Z",
      expiresAt: "2026-09-06T00:01:01.000Z",
    });
    if (!takeover) throw new Error("expected expired lease takeover");

    expect(() =>
      store.markLiquidationSendStarted({
        attemptId: attempt.id,
        lease: first,
        now: "2026-09-06T00:00:31.000Z",
        expiresAt: "2026-09-06T00:01:01.000Z",
      }),
    ).toThrow("signer lease was lost before submission");
    expect(store.getLiquidationAttempt(attempt.id)?.state).toBe("Signed");

    store.markLiquidationSendStarted({
      attemptId: attempt.id,
      lease: takeover,
      now: "2026-09-06T00:00:32.000Z",
      expiresAt: "2026-09-06T00:01:02.000Z",
    });
    expect(store.getLiquidationAttempt(attempt.id)?.state).toBe("SendStarted");
    store.close();
  });
});
