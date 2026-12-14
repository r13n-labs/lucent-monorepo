import { describe, expect, it } from "vitest";

import {
  type CycleMeasurement,
  formatTable,
  measureExecutionClients,
  measureLiquidation,
  measureRedemption,
  measureTtl,
  pacedSeconds,
  perHour,
} from "./rpc-budget-scenarios.js";

/**
 * Request budgets of one steady-state cycle per keeper in its mainnet example configuration,
 * measured against a loopback fake Soroban RPC. A regression that reintroduces a redundant call
 * (a getAccount before a read-only simulation, a 1.9 MB getLatestLedger for a sequence, a policy
 * refresh on an unchanged ledger, a probe at poll cadence) changes these counts and fails here.
 *
 * `RPC_BUDGET_REPORT=1 npx vitest run test/rpc-request-budget.test.ts` prints the full table.
 */

function cycleOf(cycles: readonly CycleMeasurement[], name: string): CycleMeasurement {
  const found = cycles.find((cycle) => cycle.name === name);
  if (!found) throw new Error(`no measured cycle named ${name}`);
  return found;
}

describe("liquidation keeper request budget (mainnet example config)", () => {
  it("spends a fixed number of requests per tick and none on an unchanged ledger", async () => {
    const { cycles } = await measureLiquidation();
    expect(cycleOf(cycles, "event poll, new ledger").counts).toEqual({
      getEvents: 1,
      getHealth: 1,
      simulateTransaction: 13,
    });
    // Nothing closed: the event poll, plus one independent getHealth that confirms it (an event tip
    // can stall on empty pages), instead of the thirteen policy reads.
    expect(cycleOf(cycles, "event poll, ledger unchanged").counts).toEqual({
      getEvents: 1,
      getHealth: 1,
    });
    expect(cycleOf(cycles, "full reconcile").counts).toEqual({
      getEvents: 2,
      getHealth: 1,
      simulateTransaction: 17,
    });
    expect(cycleOf(cycles, "health probe").counts).toEqual({ getHealth: 1 });
  });

  it("never pulls a full ledger or loads an account for a read-only call", async () => {
    const { cycles } = await measureLiquidation();
    for (const cycle of cycles) {
      expect(cycle.counts.getLatestLedger).toBeUndefined();
      expect(cycle.detail["getLedgerEntries(account)"]).toBeUndefined();
      expect(Object.values(cycle.bytes).reduce((a, b) => a + b, 0)).toBeLessThan(64 * 1024);
    }
  });

  it("probes at its own, slower cadence than the 5 s event poll", async () => {
    const { cycles } = await measureLiquidation();
    expect(cycleOf(cycles, "health probe").intervalMs).toBe(30_000);
    expect((await measureLiquidation({ RPC_PROBE_INTERVAL_MS: "10000" })).cycles).toContainEqual(
      expect.objectContaining({ name: "health probe", intervalMs: 10_000 }),
    );
  });
});

describe("request pacing at the default limiter rates", () => {
  it("starts a liquidation policy refresh's last request within 3 s, inside a ledger of 5.5 s", async () => {
    const { cycles, requestsPerSecond } = await measureLiquidation();
    expect(requestsPerSecond).toBe(5);
    const refresh = cycleOf(cycles, "event poll, new ledger");
    const requests = Object.values(refresh.counts).reduce((sum, count) => sum + count, 0);
    expect(requests).toBe(15);
    // 14 intervals of 200 ms.
    expect(pacedSeconds(requests, requestsPerSecond ?? 0)).toBeCloseTo(2.8, 5);
    expect(pacedSeconds(requests, requestsPerSecond ?? 0)).toBeLessThan(3);
  });

  it("sustains each keeper's average request rate with the share it is given", async () => {
    const liquidation = await measureLiquidation();
    const redemption = await measureRedemption();
    const ttl = await measureTtl();
    for (const { keeper, cycles, requestsPerSecond } of [liquidation, redemption, ttl]) {
      const perSecond =
        Object.values(perHour(cycles)).reduce((sum, count) => sum + count, 0) / 3_600;
      expect(perSecond, keeper).toBeLessThan(requestsPerSecond ?? 0);
    }
  });
});

describe("liquidation keeper request budget with the lens on", () => {
  it("reads a new ledger's branch policy with one simulation and nothing else", async () => {
    const { cycles } = await measureLiquidation({}, true);
    // The branch worker's per-ledger refresh: an event poll and one lens simulation. The ledger
    // comes from the simulation itself, so the getHealth of the individual reads is gone too.
    expect(cycleOf(cycles, "event poll, new ledger").counts).toEqual({
      getEvents: 1,
      simulateTransaction: 1,
    });
    expect(cycleOf(cycles, "event poll, ledger unchanged").counts).toEqual({
      getEvents: 1,
      getHealth: 1,
    });
  });

  it("pays for the individual reads once per cross-check interval, with the hash re-verified", async () => {
    const { cycles } = await measureLiquidation({}, true);
    const check = cycleOf(cycles, "event poll, lens cross-check");
    expect(check.intervalMs).toBe(60_000);
    // 13 individual simulations and their ledger read, the lens's one, and the two ledger-entry
    // reads (contract instance, then code) that check the lens's Wasm against its pin.
    expect(check.counts).toEqual({
      getEvents: 1,
      getHealth: 1,
      getLedgerEntries: 2,
      simulateTransaction: 14,
    });
  });

  it("leaves the full reconcile on individual reads", async () => {
    const { cycles } = await measureLiquidation({}, true);
    expect(cycleOf(cycles, "full reconcile").counts).toEqual({
      getEvents: 2,
      getHealth: 1,
      simulateTransaction: 17,
    });
  });

  it("spends far fewer requests per hour than without it", async () => {
    const off = perHour((await measureLiquidation()).cycles);
    const on = perHour((await measureLiquidation({}, true)).cycles);
    const total = (counts: Record<string, number>) =>
      Object.values(counts).reduce((sum, count) => sum + count, 0);
    // The default cross-check keeps a minute-old individual read in the budget, so the saving is
    // about 70% rather than the per-cycle 95%; a longer interval buys more (see the README table).
    expect(total(on)).toBeLessThan(total(off) / 3);
  });
});

describe("redemption keeper request budget with the lens on", () => {
  it("quotes a new ledger with one simulation behind the monitor's ledger fence", async () => {
    const { cycles } = await measureRedemption({}, false, true);
    // The monitor's own getHealth (is a re-read needed at all?) is unchanged; the snapshot itself
    // is one simulation at one ledger, so the before-and-after ledger reads of the individual
    // snapshot are gone too.
    expect(cycleOf(cycles, "quote snapshot, new ledger").counts).toEqual({
      getHealth: 1,
      simulateTransaction: 1,
    });
    // A cross-check re-runs the individual snapshot (3 ledger reads, 14 simulations), the lens
    // and the Wasm-hash read.
    expect(cycleOf(cycles, "quote snapshot, lens cross-check").counts).toEqual({
      getHealth: 3,
      getLedgerEntries: 2,
      simulateTransaction: 15,
    });
  });
});

describe("execution clients request budget (mainnet example config)", () => {
  it("counts the liquidation executor's per-tick signer-balance read", async () => {
    const { cycles } = await measureExecutionClients();
    const read = cycleOf(cycles, "signer balance read, every tick");
    expect(read.counts).toEqual({ getLedgerEntries: 1 });
    expect(read.intervalMs).toBe(5_000);
  });
});

describe("redemption keeper request budget (mainnet example config)", () => {
  it("quotes with one simulation per contract read and cheap ledger fences", async () => {
    const { cycles } = await measureRedemption();
    const snapshot = cycleOf(cycles, "quote snapshot, new ledger");
    expect(snapshot.counts).toEqual({ getHealth: 3, simulateTransaction: 14 });
    expect(snapshot.counts.getLatestLedger).toBeUndefined();
    expect(snapshot.detail["getLedgerEntries(account)"]).toBeUndefined();
    expect(cycleOf(cycles, "dependency poll").counts).toEqual({ getHealth: 1 });
  });

  it("does not snapshot every 5 s while it only quotes", async () => {
    const { cycles } = await measureRedemption();
    expect(cycleOf(cycles, "quote snapshot, new ledger").intervalMs).toBe(30_000);
    expect(cycleOf(cycles, "dependency poll").intervalMs).toBe(30_000);
  });

  it("at the 5 s execution cadence skips a snapshot when no ledger closed", async () => {
    const { cycles } = await measureRedemption({
      REDEMPTION_POLL_INTERVAL_MS: "5000",
      REDEMPTION_MAX_SNAPSHOT_AGE_MS: "15000",
    });
    expect(cycleOf(cycles, "refresh, ledger unchanged").counts).toEqual({ getHealth: 1 });
    expect(cycleOf(cycles, "quote snapshot, new ledger").counts).toEqual({
      getHealth: 3,
      simulateTransaction: 14,
    });
  });

  it("probes the pinned submit endpoint too once it executes", async () => {
    const { cycles } = await measureRedemption({}, true);
    expect(cycleOf(cycles, "dependency poll").counts).toEqual({ getHealth: 2 });
  });
});

describe("TTL keeper request budget (mainnet example config)", () => {
  it("audits with batched ledger-entry reads and probes once a minute", async () => {
    const { cycles } = await measureTtl();
    expect(cycleOf(cycles, "audit").counts).toEqual({ getLedgerEntries: 3 });
    expect(cycleOf(cycles, "dependency poll").counts).toEqual({ getHealth: 1 });
    expect(cycleOf(cycles, "dependency poll").intervalMs).toBe(60_000);
  });
});

describe("request budget report", () => {
  it.skipIf(!process.env.RPC_BUDGET_REPORT)(
    "prints the per-cycle request table",
    async () => {
      const executionCadence = await measureRedemption(
        {
          REDEMPTION_POLL_INTERVAL_MS: "5000",
          REDEMPTION_MAX_SNAPSHOT_AGE_MS: "15000",
        },
        true,
      );
      const measurements = [
        await measureLiquidation(),
        await measureLiquidation({}, true),
        await measureRedemption(),
        await measureRedemption({}, false, true),
        { ...executionCadence, keeper: "redemption (execution-enabled cadence, 5 s)" },
        await measureTtl(),
        await measureExecutionClients(),
      ];
      process.stdout.write(`\n${formatTable(measurements)}\n`);
      expect(measurements).toHaveLength(7);
    },
    120_000,
  );
});
