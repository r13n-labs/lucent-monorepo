import { resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/liquidation/config/schema.js";
import { loadRedemptionConfig } from "../src/redemption/config/schema.js";

const DEPLOYMENT = resolve(import.meta.dirname, "fixtures/local-deployment.json");
const VIEWER = Keypair.random().publicKey();

function load(execution: boolean, overrides: Record<string, string> = {}) {
  const { runtime } = loadRedemptionConfig({
    LUCENT_DEPLOYMENT_FILE: DEPLOYMENT,
    // Execution derives its viewer from the signer; a monitor-only keeper needs one.
    ...(execution
      ? {
          REDEMPTION_EXECUTION_ENABLED: "true",
          REDEMPTION_REDEEMER_SECRET: Keypair.random().secret(),
        }
      : { VIEWER_PUBLIC_KEY: VIEWER }),
    ...overrides,
  });
  return { poll: runtime.pollIntervalMs, age: runtime.maxSnapshotAgeMs };
}

/**
 * Every combination of the two settings that was valid before the defaults changed (poll default
 * 5 s, age default 15 s, age at least two polls) must still load, with the operator's explicit
 * values untouched, and an explicit pair that breaks the rule must still fail.
 */
describe.each([
  ["execution disabled", false, 30_000],
  ["execution enabled", true, 5_000],
] as const)("redemption poll interval and freshness bound, %s", (_name, execution, defaultPoll) => {
  it("neither set: the keeper's default cadence and the bound it implies", () => {
    expect(load(execution)).toEqual({
      poll: defaultPoll,
      age: Math.max(15_000, defaultPoll * 2),
    });
  });

  it("age only (the monitor-only deployment of REDEMPTION_MAX_SNAPSHOT_AGE_MS=15000)", () => {
    // Valid before: poll defaulted to 5 s. A bound the default cadence cannot hold gets a cadence
    // that can, never a startup failure; the bound itself is used as written.
    expect(load(execution, { REDEMPTION_MAX_SNAPSHOT_AGE_MS: "15000" })).toEqual({
      poll: 5_000,
      age: 15_000,
    });
    expect(load(execution, { REDEMPTION_MAX_SNAPSHOT_AGE_MS: "10000" })).toEqual({
      poll: 5_000,
      age: 10_000,
    });
    // A bound that is roomy enough for the default cadence keeps it.
    expect(load(execution, { REDEMPTION_MAX_SNAPSHOT_AGE_MS: "120000" })).toEqual({
      poll: defaultPoll,
      age: 120_000,
    });
    // Tighter than the old 5 s default could hold (rejected before): the fastest cadence that fits.
    expect(load(execution, { REDEMPTION_MAX_SNAPSHOT_AGE_MS: "2000" })).toEqual({
      poll: 1_000,
      age: 2_000,
    });
  });

  it("poll only", () => {
    expect(load(execution, { REDEMPTION_POLL_INTERVAL_MS: "5000" })).toEqual({
      poll: 5_000,
      age: 15_000,
    });
    expect(load(execution, { REDEMPTION_POLL_INTERVAL_MS: "7500" })).toEqual({
      poll: 7_500,
      age: 15_000,
    });
    // The bound follows a slower cadence instead of failing.
    expect(load(execution, { REDEMPTION_POLL_INTERVAL_MS: "20000" })).toEqual({
      poll: 20_000,
      age: 40_000,
    });
    expect(load(execution, { REDEMPTION_POLL_INTERVAL_MS: "1000" })).toEqual({
      poll: 1_000,
      age: 15_000,
    });
  });

  it("both set: used as written, and an incompatible pair still fails", () => {
    const both = (poll: string, age: string) =>
      load(execution, {
        REDEMPTION_POLL_INTERVAL_MS: poll,
        REDEMPTION_MAX_SNAPSHOT_AGE_MS: age,
      });
    expect(both("5000", "15000")).toEqual({ poll: 5_000, age: 15_000 });
    expect(both("1000", "2000")).toEqual({ poll: 1_000, age: 2_000 });
    expect(both("5000", "10000")).toEqual({ poll: 5_000, age: 10_000 });
    expect(() => both("5000", "9999")).toThrow(/at least two poll intervals/);
    expect(() => both("20000", "30000")).toThrow(/at least two poll intervals/);
  });
});

describe("other settings the request-budget change made optional or re-defaulted", () => {
  it("keeps the dependency poll interval separate from the quote cadence", () => {
    const base = { LUCENT_DEPLOYMENT_FILE: DEPLOYMENT, VIEWER_PUBLIC_KEY: VIEWER };
    expect(
      loadRedemptionConfig({ ...base, REDEMPTION_POLL_INTERVAL_MS: "1000" }).runtime
        .dependencyPollIntervalMs,
    ).toBe(30_000);
    expect(
      loadRedemptionConfig({ ...base, REDEMPTION_DEPENDENCY_POLL_INTERVAL_MS: "5000" }).runtime
        .dependencyPollIntervalMs,
    ).toBe(5_000);
  });

  it("loads a liquidation environment that predates RPC_PROBE_INTERVAL_MS, at any valid poll", () => {
    const base = { LUCENT_DEPLOYMENT_FILE: DEPLOYMENT, VIEWER_PUBLIC_KEY: VIEWER };
    for (const poll of ["1000", "5000", "60000"]) {
      expect(loadConfig({ ...base, POLL_INTERVAL_MS: poll }).runtime.rpcProbeIntervalMs).toBe(
        30_000,
      );
    }
    expect(loadConfig({ ...base, RPC_PROBE_INTERVAL_MS: "5000" }).runtime.rpcProbeIntervalMs).toBe(
      5_000,
    );
  });
});
