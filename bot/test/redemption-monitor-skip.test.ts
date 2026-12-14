import { resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import { redemptionRig, withFake } from "./rpc-budget-scenarios.js";

afterEach(() => vi.useRealTimers());

const FAST = { REDEMPTION_POLL_INTERVAL_MS: "5000", REDEMPTION_MAX_SNAPSHOT_AGE_MS: "15000" };

describe("redemption monitor skips a snapshot when no ledger closed", () => {
  it("keeps the snapshot and spends one getHealth", async () => {
    await withFake(async (fake, directory) => {
      const { monitor, metrics } = redemptionRig(fake, directory, { overrides: FAST });
      await monitor.refresh();
      const first = monitor.status();
      expect(first.lastError).toBeNull();
      fake.reset();
      await monitor.refresh();
      expect(fake.counts()).toEqual({ getHealth: 1 });
      expect(monitor.status().snapshot).toBe(first.snapshot);
      expect(monitor.status().lastSuccessAt).toBe(first.lastSuccessAt);
      expect(await metrics.registry.metrics()).toContain(
        'lucent_redemption_refreshes_total{result="skipped"} 1',
      );
    });
  });

  it("re-reads as soon as a ledger closes", async () => {
    await withFake(async (fake, directory) => {
      const { monitor } = redemptionRig(fake, directory, { overrides: FAST });
      await monitor.refresh();
      const before = monitor.status().snapshot;
      fake.advanceLedger();
      fake.reset();
      await monitor.refresh();
      expect(fake.counts().simulateTransaction).toBeGreaterThan(10);
      expect(monitor.status().snapshot).not.toBe(before);
      expect(monitor.status().snapshot?.ledgerEnd).toBe(BigInt(fake.ledger));
    });
  });

  it("re-reads an unchanged ledger once the snapshot is half the maximum age", async () => {
    await withFake(async (fake, directory) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { monitor } = redemptionRig(fake, directory, { overrides: FAST });
      await monitor.refresh();
      const before = monitor.status();
      vi.setSystemTime(Date.now() + 7_499);
      fake.reset();
      await monitor.refresh();
      expect(fake.counts()).toEqual({ getHealth: 1 });
      vi.setSystemTime(Date.now() + 2);
      fake.reset();
      await monitor.refresh();
      expect(fake.counts().simulateTransaction).toBeGreaterThan(10);
      expect(monitor.status().lastSuccessAt).not.toBe(before.lastSuccessAt);
    });
  });

  it("fails the refresh, not the snapshot, when the ledger probe fails", async () => {
    await withFake(async (fake, directory) => {
      const { monitor } = redemptionRig(fake, directory, { overrides: FAST });
      await monitor.refresh();
      fake.failure = { status: 502 };
      await monitor.refresh();
      expect(monitor.status().lastError).not.toBeNull();
      expect(monitor.status().snapshot).not.toBeNull();
    });
  });
});

describe("redemption poll interval defaults", () => {
  it("quotes every 30 s with a 60 s freshness bound while execution is disabled", async () => {
    await withFake(async (fake, directory) => {
      const { config } = redemptionRig(fake, directory);
      expect(config.runtime.executionEnabled).toBe(false);
      expect(config.runtime.pollIntervalMs).toBe(30_000);
      expect(config.runtime.maxSnapshotAgeMs).toBe(60_000);
      expect(config.runtime.dependencyPollIntervalMs).toBe(30_000);
    });
  });

  it("honours explicit values and still requires two poll intervals of freshness", async () => {
    await withFake(async (fake, directory) => {
      const { config } = redemptionRig(fake, directory, { overrides: FAST });
      expect(config.runtime.pollIntervalMs).toBe(5_000);
      expect(config.runtime.maxSnapshotAgeMs).toBe(15_000);
      expect(() =>
        redemptionRig(fake, directory, {
          overrides: {
            REDEMPTION_POLL_INTERVAL_MS: "20000",
            REDEMPTION_MAX_SNAPSHOT_AGE_MS: "30000",
          },
        }),
      ).toThrow(/at least two poll intervals/);
    });
  });

  it("keeps the 5 s cadence and 15 s freshness bound when execution is enabled", () => {
    const config = loadRedemptionConfig({
      LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/local-deployment.json"),
      REDEMPTION_EXECUTION_ENABLED: "true",
      REDEMPTION_REDEEMER_SECRET: Keypair.random().secret(),
    });
    expect(config.runtime.pollIntervalMs).toBe(5_000);
    expect(config.runtime.maxSnapshotAgeMs).toBe(15_000);
  });
});
