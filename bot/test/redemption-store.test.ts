import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RedemptionSqliteStore } from "../src/redemption/storage/sqlite-store.js";

const directories: string[] = [];

function store() {
  const directory = mkdtempSync(join(tmpdir(), "lucent-redemption-store-"));
  directories.push(directory);
  return new RedemptionSqliteStore(join(directory, "state.sqlite"));
}

afterEach(() => {
  vi.useRealTimers();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("redemption store", () => {
  it("persists the signed envelope before SendStarted and then confirms", () => {
    const db = store();
    let attempt = db.create({
      id: "attempt-1",
      networkFingerprint: "network",
      sourceAccount: "source",
      amount: 10_000_000n,
      maximumFee: 5_000_000_000_000n,
      preflight: { ledger: 12n },
    });
    attempt = db.transition(attempt.id, "Simulating");
    attempt = db.transition(attempt.id, "Simulated", {
      simulationLedger: 12n,
      sourceSequence: 9n,
      maxTime: 100n,
      totalFee: 900_000n,
    });
    attempt = db.transition(attempt.id, "Signed", {
      signedEnvelopeXdr: "AAAA",
      transactionHash: "hash",
    });
    expect(attempt.signedEnvelopeXdr).toBe("AAAA");
    expect(attempt.transactionHash).toBe("hash");
    attempt = db.transition(attempt.id, "SendStarted", {
      sendStartedAt: "2026-09-07T00:00:00.000Z",
    });
    attempt = db.transition(attempt.id, "Submitted", { submissionStatus: "PENDING" });
    expect(() =>
      db.transition(attempt.id, "Confirmed", {
        actualFeeStroops: 900_001n,
        result: {
          requestedDebt: 10_000_000n,
          allocatedDebt: 10_000_000n,
          redeemedDebt: 10_000_000n,
          collateralSent: 49_000_000n,
          collateralFee: 1_000_000n,
          branchesUsed: 1,
        },
      }),
    ).toThrow(/actual redemption fee/);
    attempt = db.transition(attempt.id, "Confirmed", {
      confirmedLedger: 13n,
      actualFeeStroops: 800_000n,
      result: {
        requestedDebt: 10_000_000n,
        allocatedDebt: 10_000_000n,
        redeemedDebt: 10_000_000n,
        collateralSent: 49_000_000n,
        collateralFee: 1_000_000n,
        branchesUsed: 1,
      },
    });
    expect(attempt.state).toBe("Confirmed");
    expect(attempt.result?.redeemedDebt).toBe(10_000_000n);
    expect(attempt.actualFeeStroops).toBe(800_000n);
    expect(attempt.completedAt).not.toBeNull();
    expect(db.listActive("network", "source")).toEqual([]);
    db.close();
  });

  it("rejects unsafe state skips", () => {
    const db = store();
    const attempt = db.create({
      id: "attempt-2",
      networkFingerprint: "network",
      sourceAccount: "source",
      amount: 1n,
      maximumFee: 1n,
      preflight: {},
    });
    expect(() => db.transition(attempt.id, "Signed")).toThrow(/invalid redemption attempt/);
    db.close();
  });

  it("allows a submitted transaction to terminate as expired and unobserved", () => {
    const db = store();
    let attempt = db.create({
      id: "attempt-expired",
      networkFingerprint: "network",
      sourceAccount: "source",
      amount: 1n,
      maximumFee: 1n,
      preflight: {},
    });
    attempt = db.transition(attempt.id, "Simulating");
    attempt = db.transition(attempt.id, "Simulated");
    attempt = db.transition(attempt.id, "Signed", {
      signedEnvelopeXdr: "AAAA",
      transactionHash: "hash",
    });
    attempt = db.transition(attempt.id, "SendStarted");
    attempt = db.transition(attempt.id, "Submitted");
    attempt = db.transition(attempt.id, "ExpiredUnobserved");

    expect(attempt.completedAt).not.toBeNull();
    expect(db.listActive("network", "source")).toEqual([]);
    db.close();
  });

  it("persists fail-closed pause and expiring one-shot approval controls", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-07T00:00:00.000Z"));
    const db = store();

    expect(db.getControl()).toMatchObject({
      paused: true,
      approvalPending: false,
      approvalExpiresAt: null,
    });
    expect(() => db.grantOneShotApproval(60_000, "scope-a")).toThrow(/must be resumed/);
    db.setPaused(false);
    expect(db.grantOneShotApproval(60_000, "scope-a")).toMatchObject({
      paused: false,
      approvalPending: true,
      approvalExpiresAt: "2026-09-07T00:01:00.000Z",
    });
    expect(db.getControl("scope-b").approvalPending).toBe(false);
    expect(db.consumeOneShotApproval("scope-b")).toBe(false);
    expect(db.consumeOneShotApproval("scope-a")).toBe(true);
    expect(db.consumeOneShotApproval("scope-a")).toBe(false);

    db.grantOneShotApproval(60_000, "scope-a");
    vi.setSystemTime(new Date("2026-09-07T00:01:01.000Z"));
    expect(db.consumeOneShotApproval("scope-a")).toBe(false);
    expect(db.setPaused(true)).toMatchObject({
      paused: true,
      approvalPending: false,
      approvalExpiresAt: null,
    });
    db.close();
  });

  it("upgrades a Phase 3 control table without losing its fail-closed state", () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-redemption-store-v3-"));
    directories.push(directory);
    const path = join(directory, "state.sqlite");
    const legacy = new Database(path);
    legacy.exec(`
      CREATE TABLE redemption_control (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        paused INTEGER NOT NULL,
        approval_pending INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO redemption_control(id, paused, approval_pending, updated_at)
        VALUES (1, 1, 0, '2026-09-07T00:00:00.000Z');
    `);
    legacy.close();

    const upgraded = new RedemptionSqliteStore(path);
    expect(upgraded.getControl()).toEqual({
      paused: true,
      approvalPending: false,
      approvalExpiresAt: null,
      updatedAt: "2026-09-07T00:00:00.000Z",
    });
    upgraded.close();
  });
});
