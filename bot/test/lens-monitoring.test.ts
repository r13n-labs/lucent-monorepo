import { describe, expect, it } from "vitest";

import { type FakeSorobanRpc, SimulationFailure } from "./fake-soroban-rpc.js";
import {
  LENS_CONTRACT_ID,
  failed,
  installLens,
  liquidationView,
  redemptionView,
  skipped,
  u32,
} from "./lens-fixtures.js";
import {
  type LiquidationRig,
  type RedemptionRig,
  liquidationRig,
  redemptionRig,
  withFake,
} from "./rpc-budget-scenarios.js";

/**
 * The lens-backed reads of both keepers, end to end through the production reader, guard, codec
 * and transport on a loopback RPC. The individual contract handlers always tell the truth; each
 * test changes only what the lens says.
 */

type Fake = FakeSorobanRpc;

async function liquidation<T>(
  run: (context: {
    fake: Fake;
    rig: LiquidationRig;
    branch: LiquidationRig["config"]["deployment"]["branches"][number];
    lensCalls: () => number;
  }) => Promise<T>,
): Promise<T> {
  return withFake(async (fake, directory) => {
    const rig = liquidationRig(fake, directory, { lens: true });
    const branch = rig.config.deployment.branches[0];
    if (!branch) throw new Error("no branch");
    let calls = 0;
    const honest = () => liquidationView(rig.lensValues());
    fake.setHandler(LENS_CONTRACT_ID, "liquidation_view", () => {
      calls += 1;
      return honest();
    });
    try {
      return await run({ fake, rig, branch, lensCalls: () => calls });
    } finally {
      rig.worker.stop();
      rig.store.close();
    }
  });
}

function counter(rig: LiquidationRig | RedemptionRig, name: string): Promise<string> {
  return rig.metrics.registry.metrics().then((text) =>
    text
      .split("\n")
      .filter((line) => line.startsWith(name))
      .join("\n"),
  );
}

describe("liquidation monitoring through the lens", () => {
  it("returns the individual policy on the cross-check and the lens policy afterwards, equal", async () => {
    await liquidation(async ({ rig, branch, lensCalls }) => {
      const direct = await rig.reader.readBranchPolicy(branch);
      const checked = await rig.reader.readMonitoringPolicy(branch);
      expect(checked).toEqual({ ...direct, ledger: checked.ledger });
      expect(lensCalls()).toBe(1);
      rig.clock.now += 5_500;
      const viaLens = await rig.reader.readMonitoringPolicy(branch);
      expect(lensCalls()).toBe(2);
      expect(viaLens).toEqual({ ...direct, ledger: viaLens.ledger });
      expect(rig.reader.monitoringNotes()).toEqual([]);
    });
  });

  it("takes the ledger from the simulation it ran, not from a second request", async () => {
    await liquidation(async ({ fake, rig, branch }) => {
      await rig.reader.readMonitoringPolicy(branch);
      rig.clock.now += 5_500;
      fake.advanceLedger(3);
      fake.reset();
      const policy = await rig.reader.readMonitoringPolicy(branch);
      expect(policy.ledger).toBe(BigInt(fake.ledger));
      expect(fake.counts()).toEqual({ simulateTransaction: 1 });
    });
  });

  it("is never fooled by a lens that hides a liquidation: the cross-check returns the truth, falls back and says so", async () => {
    await liquidation(async ({ fake, rig, branch, lensCalls }) => {
      // The chain says the price is the real one; the lens claims a price 50% higher.
      fake.setHandler(LENS_CONTRACT_ID, "liquidation_view", () =>
        liquidationView({
          ...rig.lensValues(),
          price: rig.lensValues().price * 3n,
        }),
      );
      const truth = await rig.reader.readBranchPolicy(branch);
      const policy = await rig.reader.readMonitoringPolicy(branch);
      expect(policy.effectivePrice).toBe(truth.effectivePrice);
      expect(rig.reader.monitoringNotes().join("\n")).toMatch(/mismatch/);
      expect(await counter(rig, "lucent_lens_fallbacks_total")).toContain('reason="mismatch"');
      expect(await counter(rig, "lucent_lens_cross_checks_total")).toContain('outcome="mismatch"');

      // Cooling down: individual reads only, and the lens is not even asked.
      const calls = lensCalls();
      rig.clock.now += 5_500;
      fake.reset();
      const during = await rig.reader.readMonitoringPolicy(branch);
      expect(during.effectivePrice).toBe(truth.effectivePrice);
      expect(lensCalls()).toBe(calls);
      expect(fake.counts().simulateTransaction).toBe(13);
    });
  });

  it("trusts the lens again after the cooldown, once it agrees", async () => {
    await liquidation(async ({ fake, rig, branch }) => {
      fake.setHandler(LENS_CONTRACT_ID, "liquidation_view", () =>
        liquidationView({ ...rig.lensValues(), activeCount: 99n }),
      );
      await rig.reader.readMonitoringPolicy(branch);
      expect(rig.reader.monitoringNotes()).not.toEqual([]);
      fake.setHandler(LENS_CONTRACT_ID, "liquidation_view", () =>
        liquidationView(rig.lensValues()),
      );
      rig.clock.now += rig.config.runtime.lens?.fallbackCooldownMs ?? 0;
      await rig.reader.readMonitoringPolicy(branch);
      expect(rig.reader.monitoringNotes()).toEqual([]);
      expect(await counter(rig, "lucent_lens_active")).toContain("1");
    });
  });

  it("falls back, visibly, when a field of the view is a failed sub-read", async () => {
    await liquidation(async ({ fake, rig, branch }) => {
      fake.setHandler(LENS_CONTRACT_ID, "liquidation_view", () =>
        liquidationView(rig.lensValues(), { active_count: failed(9) }),
      );
      const truth = await rig.reader.readBranchPolicy(branch);
      const policy = await rig.reader.readMonitoringPolicy(branch);
      expect(policy.activeCount).toBe(truth.activeCount);
      expect(rig.reader.monitoringNotes().join("\n")).toMatch(
        /call_failed.*active_count failed with code 9/,
      );
    });
  });

  it("falls back when the live price is reported as a new terminal failure", async () => {
    await liquidation(async ({ fake, rig, branch }) => {
      fake.setHandler(LENS_CONTRACT_ID, "liquidation_view", () =>
        liquidationView({ ...rig.lensValues(), newFailure: true }),
      );
      const policy = await rig.reader.readMonitoringPolicy(branch);
      // The individual reads answer, and they do not report a failure: the lens was wrong.
      expect(policy.effectivePrice).toBeGreaterThan(0n);
      expect(rig.reader.monitoringNotes().join("\n")).toMatch(/call_failed/);
    });
  });

  it("falls back when the simulation itself fails, as a budget overrun would", async () => {
    await liquidation(async ({ fake, rig, branch }) => {
      fake.setHandler(
        LENS_CONTRACT_ID,
        "liquidation_view",
        () => new SimulationFailure("HostError: Error(Budget, ExceededLimit)"),
      );
      const policy = await rig.reader.readMonitoringPolicy(branch);
      expect(policy.effectivePrice).toBeGreaterThan(0n);
      expect(rig.reader.monitoringNotes().join("\n")).toMatch(/ExceededLimit/);
      // A failed simulation is the lens's fault, not the endpoint's: the circuit stays closed.
      expect(rig.pool.statuses().every((endpoint) => endpoint.healthy)).toBe(true);
    });
  });

  it("falls back on a lens version it does not understand", async () => {
    await liquidation(async ({ fake, rig, branch }) => {
      fake.setHandler(LENS_CONTRACT_ID, "liquidation_view", () =>
        liquidationView(rig.lensValues(), { lens_version: u32(2) }),
      );
      await rig.reader.readMonitoringPolicy(branch);
      expect(rig.reader.monitoringNotes().join("\n")).toMatch(/unsupported lens version 2/);
    });
  });

  it("falls back, as a hash mismatch, when the deployed lens is not the pinned Wasm", async () => {
    await liquidation(async ({ fake, rig, branch, lensCalls }) => {
      installLens(fake, Buffer.from("a different artifact"));
      const policy = await rig.reader.readMonitoringPolicy(branch);
      expect(policy.effectivePrice).toBeGreaterThan(0n);
      expect(lensCalls()).toBe(0);
      expect(rig.reader.monitoringNotes().join("\n")).toMatch(
        /hash_mismatch.*does not match the pinned/,
      );
      expect(await counter(rig, "lucent_lens_fallbacks_total")).toContain('reason="hash_mismatch"');
    });
  });

  it("lets an RPC outage fail the read exactly as it would without a lens", async () => {
    await liquidation(async ({ fake, rig, branch }) => {
      await rig.reader.readMonitoringPolicy(branch);
      rig.clock.now += 5_500;
      fake.failure = { status: 503, body: "unavailable" };
      await expect(rig.reader.readMonitoringPolicy(branch)).rejects.toThrow();
      expect(rig.reader.monitoringNotes()).toEqual([]);
    });
  });

  it("never reads the lens for the authoritative policy", async () => {
    await liquidation(async ({ fake, rig, branch, lensCalls }) => {
      // A lens that would lie about everything.
      fake.setHandler(LENS_CONTRACT_ID, "liquidation_view", () =>
        liquidationView({ ...rig.lensValues(), price: 1n, activeCount: 7n, shutdownTime: 5n }),
      );
      const policy = await rig.reader.readBranchPolicy(branch);
      expect(policy.effectivePrice).toBe(1_000_000_000_000_000n);
      expect(policy.activeCount).toBe(1n);
      expect(policy.shutdown).toBe(false);
      expect(lensCalls()).toBe(0);
    });
  });

  it("reads individually, request for request, when no lens is configured", async () => {
    await withFake(async (fake, directory) => {
      const rig = liquidationRig(fake, directory, {});
      const branch = rig.config.deployment.branches[0];
      if (!branch) throw new Error("no branch");
      try {
        // The first read of a reviewed ABI also loads its spec; steady state is what is counted.
        await rig.reader.readMonitoringPolicy(branch);
        fake.reset();
        await rig.reader.readMonitoringPolicy(branch);
        expect(fake.counts()).toEqual({ getHealth: 1, simulateTransaction: 13 });
        expect(rig.reader.monitoringNotes()).toEqual([]);
      } finally {
        rig.worker.stop();
        rig.store.close();
      }
    });
  });
});

async function redemption<T>(
  run: (context: { fake: Fake; rig: RedemptionRig; amount: bigint }) => Promise<T>,
): Promise<T> {
  return withFake(async (fake, directory) => {
    const rig = redemptionRig(fake, directory, { lens: true });
    const amount = rig.config.runtime.aquarius?.sizing?.minimumAmount ?? rig.config.runtime.amount;
    return run({ fake, rig, amount });
  });
}

describe("redemption monitoring through the lens", () => {
  it("builds the same snapshot as the individual reads, in one simulation", async () => {
    await redemption(async ({ fake, rig, amount }) => {
      const direct = await rig.reader.readSnapshot(amount);
      const checked = await rig.reader.readMonitoringSnapshot(amount);
      expect(checked.branches).toEqual(direct.branches);
      expect(checked.routing).toEqual(direct.routing);
      expect(checked.projection).toEqual(direct.projection);
      expect(checked.blockedReasons).toEqual(direct.blockedReasons);
      rig.clock.now += 30_000;
      fake.reset();
      const viaLens = await rig.reader.readMonitoringSnapshot(amount);
      expect(fake.counts()).toEqual({ simulateTransaction: 1 });
      expect(viaLens.branches).toEqual(direct.branches);
      expect(viaLens.ledgerSpan).toBe(0);
      expect(viaLens.ledger).toBe(BigInt(fake.ledger));
      expect(viaLens.baseRate).toBe(direct.baseRate);
      expect(viaLens.iterationLimit).toBe(direct.iterationLimit);
    });
  });

  it("returns the truth and falls back when the lens misstates the allocation", async () => {
    await redemption(async ({ fake, rig, amount }) => {
      fake.setHandler(LENS_CONTRACT_ID, "redemption_view", () =>
        redemptionView({ ...rig.lensValues(amount), allocatedDebt: amount + 1n }),
      );
      const truth = await rig.reader.readSnapshot(amount);
      const snapshot = await rig.reader.readMonitoringSnapshot(amount);
      expect(snapshot.routing.allocatedDebt).toBe(truth.routing.allocatedDebt);
      expect(rig.reader.monitoringNotes().join("\n")).toMatch(/allocated/);
    });
  });

  it("returns the truth when the lens hides a registry blocker, by cross-check", async () => {
    await redemption(async ({ fake, rig, amount }) => {
      const wrong = rig.lensValues(amount);
      fake.setHandler(LENS_CONTRACT_ID, "redemption_view", () =>
        redemptionView({ ...wrong, branch: { ...wrong.branch, redeemable: false } }),
      );
      const truth = await rig.reader.readSnapshot(amount);
      const snapshot = await rig.reader.readMonitoringSnapshot(amount);
      expect(snapshot.blockedReasons).toEqual(truth.blockedReasons);
      expect(snapshot.branches[0]?.redeemable).toBe(true);
    });
  });

  it("reads on individually, for one cycle only, when the lens walk is too short", async () => {
    await redemption(async ({ fake, rig, amount }) => {
      await rig.reader.readMonitoringSnapshot(amount);
      rig.clock.now += 5_000;
      const values = rig.lensValues(amount * 100_000n);
      // A huge request needs more troves than this walk offered, and the walk says it was cut off.
      fake.setHandler(LENS_CONTRACT_ID, "redemption_view", () =>
        redemptionView({ ...values, branch: { ...values.branch, walkEnd: "Truncated" } }),
      );
      const snapshot = await rig.reader.readMonitoringSnapshot(amount * 100_000n);
      expect(snapshot.branches).toHaveLength(1);
      expect(await counter(rig, "lucent_redemption_lens_fallbacks_total")).toContain(
        'reason="incomplete"',
      );
      // Not a cooldown: the next read goes through the lens again.
      rig.clock.now += 5_000;
      fake.setHandler(LENS_CONTRACT_ID, "redemption_view", () =>
        redemptionView(rig.lensValues(amount)),
      );
      fake.reset();
      await rig.reader.readMonitoringSnapshot(amount);
      expect(fake.counts()).toEqual({ simulateTransaction: 1 });
    });
  });

  it("falls back on a failed field and a Skipped where a value is required", async () => {
    await redemption(async ({ fake, rig, amount }) => {
      fake.setHandler(LENS_CONTRACT_ID, "redemption_view", () =>
        redemptionView(rig.lensValues(amount), { base_rate: failed(11) }),
      );
      await rig.reader.readMonitoringSnapshot(amount);
      expect(rig.reader.monitoringNotes().join("\n")).toMatch(/base_rate failed with code 11/);
      rig.clock.now += rig.config.runtime.lens?.fallbackCooldownMs ?? 0;
      fake.setHandler(LENS_CONTRACT_ID, "redemption_view", () =>
        redemptionView(rig.lensValues(amount), { base_rate: skipped() }),
      );
      await rig.reader.readMonitoringSnapshot(amount);
      expect(rig.reader.monitoringNotes().join("\n")).toMatch(/base_rate was not read/);
    });
  });

  it("always reads the authoritative snapshot individually", async () => {
    await redemption(async ({ fake, rig, amount }) => {
      let calls = 0;
      fake.setHandler(LENS_CONTRACT_ID, "redemption_view", () => {
        calls += 1;
        return redemptionView(rig.lensValues(amount));
      });
      await rig.reader.readSnapshot(amount);
      expect(calls).toBe(0);
    });
  });
});
