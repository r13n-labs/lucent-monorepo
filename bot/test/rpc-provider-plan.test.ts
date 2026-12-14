import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProviderPlan } from "./fake-soroban-rpc.js";
import { liquidationRig, redemptionRig, ttlRig, withFake } from "./rpc-budget-scenarios.js";
import { drive } from "./virtual-time.js";

/**
 * The keepers against a provider plan that answers HTTP 429 above N requests per second, with
 * the limiter configured the way the entrypoints configure it. Time is virtual: the plan's
 * window, the limiter's pacing and the loopback's latency all read the same faked clock.
 */

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** The shipped defaults of each keeper's requests per second (asserted in rpc-limiter-config). */
const DEFAULT_RATE = { liquidation: 5, redemption: 3, ttl: 1 } as const;

/** An operator on a plan of N requests/s keeps each keeper's own rate one below the plan alone. */
function tunedRate(keeper: keyof typeof DEFAULT_RATE, plan: number): number {
  return Math.min(DEFAULT_RATE[keeper], plan - 1);
}

const PLANS = [5, 10, 25] as const;

describe.each(PLANS)("a provider plan of %i requests per second", (plan) => {
  it("lets the liquidation keeper start up and refresh its policy with no 429", async () => {
    await withFake(async (fake, directory) => {
      fake.plan = new ProviderPlan(plan);
      const rig = liquidationRig(fake, directory, {
        limiter: true,
        overrides: { RPC_MAX_REQUESTS_PER_SECOND: String(tunedRate("liquidation", plan)) },
      });
      try {
        await drive(rig.worker.start());
        const branch = rig.config.deployment.branches[0];
        expect(rig.store.getBranchState(branch?.id ?? "")?.ready).toBe(true);
        for (let ledger = 0; ledger < 3; ledger += 1) {
          fake.advanceLedger();
          await drive(rig.worker.eventCycleNow());
        }
        expect(fake.limited).toBe(0);
        expect(fake.busiestSecond()).toBeLessThanOrEqual(plan);
        expect(rig.limiters?.statuses()[0]?.effectiveRate).toBe(tunedRate("liquidation", plan));
      } finally {
        rig.worker.stop();
        rig.store.close();
      }
    });
  });

  it("lets the redemption keeper take its quote snapshots with no 429", async () => {
    await withFake(async (fake, directory) => {
      fake.plan = new ProviderPlan(plan);
      const rig = redemptionRig(fake, directory, {
        limiter: true,
        submitPool: true,
        overrides: {
          REDEMPTION_RPC_MAX_REQUESTS_PER_SECOND: String(tunedRate("redemption", plan)),
        },
      });
      await drive(rig.monitor.refresh());
      expect(rig.monitor.status().lastError).toBeNull();
      for (let ledger = 0; ledger < 2; ledger += 1) {
        fake.advanceLedger();
        await drive(rig.monitor.refresh());
      }
      await drive(rig.dependencies.poll());
      expect(rig.monitor.status().lastError).toBeNull();
      expect(fake.limited).toBe(0);
      expect(fake.busiestSecond()).toBeLessThanOrEqual(plan);
    });
  });

  it("lets the TTL keeper audit with no 429", async () => {
    await withFake(async (fake, directory) => {
      fake.plan = new ProviderPlan(plan);
      const rig = ttlRig(fake, directory, {
        limiter: true,
        overrides: { TTL_RPC_MAX_REQUESTS_PER_SECOND: String(tunedRate("ttl", plan)) },
      });
      try {
        await drive(rig.service.refresh());
        expect(rig.service.status().lastError).toBeNull();
        await drive(rig.dependencies.poll());
        expect(fake.limited).toBe(0);
      } finally {
        rig.store.close();
      }
    });
  });
});

describe("the three keepers on one plan, at their defaults", () => {
  it.each([10, 25] as const)(
    "start together on a plan of %i requests per second and all become ready",
    async (perSecond) => {
      // One provider key, three keepers: the liquidation and redemption keepers and the TTL keeper
      // each talk to their own loopback endpoint (they install conflicting Wasm fixtures), and all
      // three endpoints draw on the same plan.
      const plan = new ProviderPlan(perSecond);
      await withFake(async (chain, directory) => {
        await withFake(async (audit, auditDirectory) => {
          chain.plan = plan;
          audit.plan = plan;
          const liquidation = liquidationRig(chain, directory, { limiter: true });
          const redemption = redemptionRig(chain, directory, { limiter: true, submitPool: true });
          const ttl = ttlRig(audit, auditDirectory, { limiter: true });
          try {
            await drive(
              Promise.all([
                liquidation.worker.start(),
                redemption.monitor.refresh(),
                ttl.service.refresh(),
              ]),
            );
            const branch = liquidation.config.deployment.branches[0];
            expect(liquidation.store.getBranchState(branch?.id ?? "")?.ready).toBe(true);
            expect(redemption.monitor.status().lastError).toBeNull();
            expect(ttl.service.status().lastError).toBeNull();
            // 5 + 3 + 1 requests per second against a plan of 10: the rates add up to less than
            // the plan. Alignment of the three streams can still touch the limit by a request or
            // two, which the transport absorbs (a retried read, a lowered rate), and never fails
            // a startup.
            expect(plan.limited).toBeLessThanOrEqual(2);
          } finally {
            liquidation.worker.stop();
            liquidation.store.close();
            ttl.store.close();
          }
        });
      });
    },
  );
});

describe("a default configuration on the smallest plan", () => {
  it("fails the same startup without a limiter, as it did in production", async () => {
    await withFake(async (fake, directory) => {
      fake.plan = new ProviderPlan(5);
      const rig = liquidationRig(fake, directory, {});
      try {
        await expect(drive(rig.worker.start())).rejects.toThrow(/429/);
        expect(fake.limited).toBeGreaterThan(0);
        const branch = rig.config.deployment.branches[0];
        expect(rig.store.getBranchState(branch?.id ?? "")?.ready).not.toBe(true);
      } finally {
        rig.worker.stop();
        rig.store.close();
      }
    });
  });

  it("still starts the liquidation keeper: the few 429s it meets are absorbed and slow it down", async () => {
    await withFake(async (fake, directory) => {
      fake.plan = new ProviderPlan(5);
      // The default is 5 requests per second, exactly the plan: no margin at all.
      const rig = liquidationRig(fake, directory, { limiter: true });
      try {
        await drive(rig.worker.start());
        const branch = rig.config.deployment.branches[0];
        expect(rig.store.getBranchState(branch?.id ?? "")?.ready).toBe(true);
        for (let ledger = 0; ledger < 3; ledger += 1) {
          fake.advanceLedger();
          await drive(rig.worker.eventCycleNow());
        }
        expect(fake.limited).toBeLessThanOrEqual(3);
        // Whatever it met, the gate never closed: the keeper reported no rate limiting.
        expect(rig.pool.statuses()[0]?.throttle?.state).toBe("ok");
        // And it did not keep bursting into the limit: afterwards it stays under it.
        fake.reset();
        fake.advanceLedger();
        await drive(rig.worker.eventCycleNow());
        expect(fake.limited).toBe(0);
      } finally {
        rig.worker.stop();
        rig.store.close();
      }
    });
  });
});

describe("latency of a liquidation policy refresh at the default rate", () => {
  it("completes 13 simulations well within one ledger interval, paced", async () => {
    await withFake(async (fake, directory) => {
      fake.plan = new ProviderPlan(25);
      // A mainnet simulation takes a few hundred milliseconds to answer.
      fake.latencyMs = 300;
      const rig = liquidationRig(fake, directory, { limiter: true });
      try {
        await drive(rig.worker.start());
        fake.reset();
        fake.advanceLedger();
        const started = Date.now();
        await drive(rig.worker.eventCycleNow());
        const elapsed = Date.now() - started;
        const counts = fake.counts();
        expect(counts.simulateTransaction).toBe(13);
        const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
        // Requests start 200 ms apart at 5 a second: the last of the 15 starts at 14 * 200 = 2.8 s
        // and its answer arrives 0.3 s later. Paced, so never faster than the spacing allows,
        // and nowhere near the 5 to 6 s of a ledger.
        const spacing = 200;
        expect(total).toBe(15);
        expect(elapsed).toBeGreaterThanOrEqual((total - 1) * spacing);
        // Measured: about 3.3 s (14 spacings of 200 ms plus the loopback latency and a few steps).
        expect(elapsed).toBeLessThan(3_800);
        expect(elapsed).toBeLessThan(5_000);
        expect(fake.limited).toBe(0);
      } finally {
        rig.worker.stop();
        rig.store.close();
      }
    });
  });
});
