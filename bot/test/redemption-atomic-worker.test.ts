import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { RedemptionResourceError } from "../src/redemption/domain/batching.js";
import {
  AtomicRedemptionWorker,
  type AtomicWorkerHooks,
  type AtomicWorkerOptions,
} from "../src/redemption/services/atomic-worker.js";
import type { RedemptionCycleDecision } from "../src/redemption/services/cycle-planner.js";
import { RedemptionCyclePolicyError } from "../src/redemption/services/cycle-planner.js";
import {
  type AtomicExecutor,
  AtomicDeadlineTooCloseError,
  AtomicSimulationError,
} from "../src/redemption/stellar/atomic-executor.js";
import { type AtomicAttempt, AtomicStore } from "../src/redemption/storage/atomic-store.js";
import { RpcPool } from "../src/shared/stellar/rpc-pool.js";
import { RpcTransportError } from "../src/shared/stellar/rpc-server.js";
import { getTransactionAcrossRpc } from "../src/shared/stellar/transaction-resolution.js";
import { FakeSorobanRpc } from "./fake-soroban-rpc.js";
import { MAINNET_PASSPHRASE } from "./rpc-budget-harness.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function setup(overrides: Partial<AtomicWorkerOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "atomic-worker-"));
  const store = new AtomicStore(join(directory, "journal.sqlite"), "worker-test");
  cleanup.push(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const abort = new AbortController();
  const attempt: AtomicAttempt = {
    hash: "ab".repeat(32),
    envelope: "saved-envelope",
    nonce: "1",
    sourceSequence: "2",
    maxTime: "1000",
    settlementInput: "100",
    state: "Signed",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    planJson: "{}",
    resultJson: null,
  };
  // These opaque values are passed through by the worker; executor tests check their contents.
  const decision: RedemptionCycleDecision = {
    ready: true,
    blockers: [],
    settlementBalance: 1000n,
    signerNativeBalance: 1000n,
    plan: {} as RedemptionCycleDecision["plan"],
  };
  const prepared = {} as Awaited<ReturnType<AtomicExecutor["prepare"]>>;
  const executor = {
    verify: vi.fn<AtomicExecutor["verify"]>().mockResolvedValue(),
    read: vi.fn<AtomicExecutor["read"]>().mockResolvedValue(false),
    prepare: vi.fn<AtomicExecutor["prepare"]>().mockResolvedValue(prepared),
    signAndPersist: vi.fn<AtomicExecutor["signAndPersist"]>().mockImplementation(async () => {
      store.saveSigned(attempt);
      return attempt;
    }),
    submit: vi.fn<AtomicExecutor["submit"]>().mockResolvedValue("PENDING"),
    reconcile: vi.fn<AtomicExecutor["reconcile"]>().mockResolvedValue("pending"),
  };
  const planner = { plan: vi.fn().mockResolvedValue(decision), latestSizingDecision: null };
  const options: AtomicWorkerOptions = {
    contractId: "executor",
    submitEnabled: true,
    reconcileOnly: false,
    watch: false,
    pollIntervalMs: 10,
    policyRetryMs: 25,
    cooldownMs: 1000,
    confirmationPollMs: 10,
    ...overrides,
  };
  const hooks = {
    verifyProtocol: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    onSimulation: vi.fn(),
    onTerminal: vi.fn(),
    sleep: vi.fn<NonNullable<AtomicWorkerHooks["sleep"]>>().mockResolvedValue(),
    now: () => 900000,
  };
  const confirm = async () => {
    store.finish(attempt.hash, "Confirmed", {});
    return "confirmed" as const;
  };
  const run = () =>
    new AtomicRedemptionWorker(executor, planner, store, options, hooks).run(abort.signal);
  return { store, abort, attempt, executor, planner, hooks, run, confirm, prepared, decision };
}

describe("atomic worker lifecycle", () => {
  it("replans smaller batches after resource failures and signs only the successful plan", async () => {
    const f = setup();
    f.planner.plan.mockImplementation(async (maxIterations = 24) => ({
      ...f.decision,
      plan: { ...f.decision.plan, maxIterations },
    }));
    f.executor.prepare
      .mockRejectedValueOnce(new RedemptionResourceError("HostError: Error(Budget, ExceededLimit)"))
      .mockRejectedValueOnce(new RedemptionResourceError("transaction resource limits exceeded"));
    f.executor.reconcile.mockImplementationOnce(f.confirm);
    await f.run();
    expect(f.planner.plan.mock.calls).toEqual([[], [12], [6]]);
    expect(f.executor.signAndPersist).toHaveBeenCalledExactlyOnceWith(
      f.prepared,
      { maxIterations: 6 },
      f.store,
    );
  });

  it("does not shrink a batch after an authorization failure", async () => {
    const f = setup();
    f.executor.prepare.mockRejectedValueOnce(new Error("unexpected authorization"));
    await expect(f.run()).rejects.toThrow("unexpected authorization");
    expect(f.planner.plan).toHaveBeenCalledTimes(1);
    expect(f.executor.signAndPersist).not.toHaveBeenCalled();
  });

  it("saves once, reconciles before broadcasting, and exports confirmation", async () => {
    const f = setup();
    f.executor.reconcile.mockResolvedValueOnce("pending").mockImplementationOnce(f.confirm);
    await f.run();
    expect(f.executor.signAndPersist).toHaveBeenCalledTimes(1);
    expect(f.executor.reconcile.mock.invocationCallOrder[0]).toBeLessThan(
      f.executor.submit.mock.invocationCallOrder[0] ?? 0,
    );
    expect(f.executor.submit).toHaveBeenCalledWith(f.attempt);
    expect(f.hooks.onTerminal).toHaveBeenCalledWith(f.attempt, "confirmed");
    expect(f.store.pending()).toBeNull();
  });

  it("retries backpressure with exactly the persisted envelope", async () => {
    const f = setup();
    f.executor.submit.mockResolvedValueOnce("TRY_AGAIN_LATER").mockResolvedValueOnce("PENDING");
    f.executor.reconcile
      .mockResolvedValueOnce("pending")
      .mockResolvedValueOnce("pending")
      .mockImplementationOnce(f.confirm);
    await f.run();
    expect(f.executor.submit.mock.calls).toEqual([[f.attempt], [f.attempt]]);
    expect(f.executor.signAndPersist).toHaveBeenCalledTimes(1);
    expect(f.hooks.sleep.mock.calls[0]?.[0]).toBe(2000);
  });

  it("keeps the watch loop alive when an RPC response stalls after its headers", async () => {
    const f = setup({ watch: true });
    f.executor.verify
      .mockRejectedValueOnce(
        new RpcTransportError("timeout", "RPC response timeout: no complete response within 10ms"),
      )
      .mockResolvedValue();
    f.executor.reconcile.mockImplementationOnce(f.confirm);
    f.hooks.onTerminal.mockImplementation(() => f.abort.abort());
    await f.run();
    expect(f.hooks.onEvent).toHaveBeenCalledWith(
      "atomic_retry",
      expect.objectContaining({ attempt: 1, reason: expect.stringMatching(/timeout/) }),
    );
    expect(f.executor.signAndPersist).toHaveBeenCalledTimes(1);
  });

  it("waits out a throttled status lookup for a saved envelope instead of exiting", async () => {
    const fake = new FakeSorobanRpc(MAINNET_PASSPHRASE);
    await fake.start();
    cleanup.push(() => void fake.stop());
    const clock = { now: Date.UTC(2026, 10, 25, 10, 0, 0) };
    const pool = new RpcPool(
      [fake.url],
      {},
      { clock: () => clock.now, throttle: { baseMs: 2_000, maxMs: 60_000, random: () => 0 } },
    );
    const f = setup({ watch: true, pollIntervalMs: 5_000, maximumTransientFailures: 3 });
    f.store.saveSigned(f.attempt);
    f.hooks.now = () => clock.now;
    const waits: number[] = [];
    f.hooks.sleep.mockImplementation(async (ms: number) => {
      waits.push(ms);
      // The first nine waits are shorter than the provider's Retry-After; then it elapses.
      if (waits.length > 9) {
        clock.now += ms;
        fake.failure = null;
      } else clock.now += 3_000;
    });
    // A real status lookup through the real pool and transport; the provider answers 429.
    fake.failure = { status: 429, headers: { "retry-after": "30" } };
    f.executor.reconcile.mockImplementation(async () => {
      if (fake.failure === null) return f.confirm();
      await getTransactionAcrossRpc(pool, f.attempt.hash, 1);
      return "pending" as const;
    });
    f.hooks.onTerminal.mockImplementation(() => f.abort.abort());

    await f.run(); // resolves: the watcher survived nine refusals with a budget of three

    expect(f.hooks.onTerminal).toHaveBeenCalledWith(f.attempt, "confirmed");
    expect(fake.requests).toHaveLength(1); // the 429 itself; every later lookup was refused locally
    expect(waits[0]).toBe(30_000); // the provider's Retry-After
    expect(waits.slice(1, 9).every((ms) => ms >= 5_000 && ms <= 30_000)).toBe(true);
    expect(f.hooks.onEvent).not.toHaveBeenCalledWith("atomic_retry", expect.anything());
    expect(f.hooks.onEvent).toHaveBeenCalledWith(
      "atomic_throttled",
      expect.objectContaining({ pendingHash: f.attempt.hash }),
    );
    // No resubmission and no new signature while the lookup was refused.
    expect(f.executor.submit).not.toHaveBeenCalled();
    expect(f.executor.signAndPersist).not.toHaveBeenCalled();
  });

  it("recovers a lost submit response without planning or signing a second cycle", async () => {
    const f = setup({ watch: true });
    f.executor.submit.mockRejectedValueOnce(
      Object.assign(new Error("connection lost"), { code: "ECONNRESET" }),
    );
    f.executor.reconcile.mockResolvedValueOnce("pending").mockImplementationOnce(f.confirm);
    f.hooks.onTerminal.mockImplementation(() => f.abort.abort());
    await f.run();
    expect(f.planner.plan).toHaveBeenCalledTimes(1);
    expect(f.executor.signAndPersist).toHaveBeenCalledTimes(1);
    expect(f.executor.submit).toHaveBeenCalledTimes(1);
    expect(f.store.pending()).toBeNull();
    expect(f.hooks.onEvent).toHaveBeenCalledWith(
      "atomic_retry",
      expect.objectContaining({ pendingHash: f.attempt.hash }),
    );
  });

  it("on restart reconciles existing intent before any deployment read or sizing", async () => {
    const f = setup();
    f.store.saveSigned(f.attempt);
    f.executor.reconcile.mockImplementationOnce(f.confirm);
    await f.run();
    expect(f.executor.verify).not.toHaveBeenCalled();
    expect(f.planner.plan).not.toHaveBeenCalled();
    expect(f.executor.signAndPersist).not.toHaveBeenCalled();
    expect(f.executor.submit).not.toHaveBeenCalled();
  });

  it("never submits or signs during read-only reconciliation", async () => {
    const f = setup({ reconcileOnly: true });
    f.store.saveSigned(f.attempt);
    await f.run();
    expect(f.executor.submit).not.toHaveBeenCalled();
    expect(f.executor.signAndPersist).not.toHaveBeenCalled();
    expect(f.store.pending()).toEqual(f.attempt);
  });

  it("keeps a saved intent pending without rebroadcasting while the owner has paused", async () => {
    const f = setup();
    f.store.saveSigned(f.attempt);
    f.executor.read.mockResolvedValue(true);
    await f.run();
    expect(f.executor.submit).not.toHaveBeenCalled();
    expect(f.planner.plan).not.toHaveBeenCalled();
    expect(f.store.pending()).toEqual(f.attempt);
    expect(f.hooks.onEvent).toHaveBeenCalledWith("atomic_paused", {
      contract: "executor",
      pendingHash: f.attempt.hash,
    });
  });

  it("simulation mode stops before signing", async () => {
    const f = setup({ submitEnabled: false });
    await f.run();
    expect(f.hooks.onSimulation).toHaveBeenCalledWith(f.prepared, f.decision.plan);
    expect(f.executor.signAndPersist).not.toHaveBeenCalled();
    expect(f.executor.submit).not.toHaveBeenCalled();
  });

  it("shutdown after simulation does not sign", async () => {
    const f = setup();
    f.hooks.onSimulation.mockImplementation(() => f.abort.abort());
    await f.run();
    expect(f.executor.signAndPersist).not.toHaveBeenCalled();
  });

  it("shutdown during signing preserves the intent without broadcasting", async () => {
    const f = setup();
    f.executor.signAndPersist.mockImplementation(async () => {
      f.store.saveSigned(f.attempt);
      f.abort.abort();
      return f.attempt;
    });
    await f.run();
    expect(f.executor.submit).not.toHaveBeenCalled();
    expect(f.store.pending()).toEqual(f.attempt);
  });

  it("waits while paused and resumes evaluating when the owner unpauses", async () => {
    const f = setup({ watch: true, submitEnabled: false });
    f.executor.read.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    f.hooks.onSimulation.mockImplementation(() => f.abort.abort());
    await f.run();
    expect(f.hooks.onEvent).toHaveBeenCalledWith("atomic_paused", { contract: "executor" });
    expect(f.planner.plan).toHaveBeenCalledTimes(1);
  });

  it("treats unprofitable conditions as no trade and keeps watching", async () => {
    const f = setup({ watch: true, submitEnabled: false });
    f.planner.plan.mockRejectedValueOnce(
      new RedemptionCyclePolicyError("no opportunity", ["profit below floor"]),
    );
    f.hooks.onSimulation.mockImplementation(() => f.abort.abort());
    await f.run();
    expect(f.hooks.onEvent).toHaveBeenCalledWith(
      "atomic_no_trade",
      expect.objectContaining({ blockers: ["profit below floor"] }),
    );
    expect(f.planner.plan).toHaveBeenCalledTimes(2);
  });

  it("bounds transient retries and preserves the cause", async () => {
    const f = setup({ watch: true, maximumTransientFailures: 3 });
    f.executor.verify.mockRejectedValue(
      Object.assign(new Error("upstream unavailable"), { response: { status: 503 } }),
    );
    await expect(f.run()).rejects.toThrow(/retry limit.*upstream unavailable/);
    expect(f.executor.verify).toHaveBeenCalledTimes(3);
    expect(f.hooks.sleep.mock.calls.map(([ms]) => ms)).toEqual([10, 20]);
    expect(f.executor.signAndPersist).not.toHaveBeenCalled();
  });

  it("requotes after a rejected simulation without signing the rejected attempt", async () => {
    const f = setup({ watch: true, submitEnabled: false });
    f.executor.prepare.mockRejectedValueOnce(new AtomicSimulationError("market moved"));
    f.hooks.onSimulation.mockImplementation(() => f.abort.abort());
    await f.run();
    expect(f.planner.plan).toHaveBeenCalledTimes(2);
    expect(f.executor.signAndPersist).not.toHaveBeenCalled();
  });

  it("replans after insufficient time before the deadline instead of leaving the watch loop", async () => {
    const f = setup({ watch: true, submitEnabled: true });
    f.executor.signAndPersist
      .mockRejectedValueOnce(new AtomicDeadlineTooCloseError())
      .mockImplementationOnce(async () => {
        f.store.saveSigned(f.attempt);
        return f.attempt;
      });
    f.executor.reconcile.mockImplementationOnce(f.confirm);
    f.hooks.onTerminal.mockImplementation(() => f.abort.abort());
    await f.run();
    // The second pass planned and prepared again before signing; nothing was persisted by the first.
    expect(f.planner.plan).toHaveBeenCalledTimes(2);
    expect(f.executor.prepare).toHaveBeenCalledTimes(2);
    expect(f.executor.signAndPersist).toHaveBeenCalledTimes(2);
    expect(f.hooks.onEvent).toHaveBeenCalledWith(
      "atomic_retry",
      expect.objectContaining({ attempt: 1, reason: expect.stringMatching(/remaining time/) }),
    );
  });

  it("still bounds repeated deadline failures", async () => {
    const f = setup({ watch: true, maximumTransientFailures: 2 });
    f.executor.signAndPersist.mockRejectedValue(new AtomicDeadlineTooCloseError());
    await expect(f.run()).rejects.toThrow(/retry limit.*remaining time/);
    expect(f.executor.signAndPersist).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      "a source or signature error",
      new Error("atomic transaction source, signatures or time bounds are invalid"),
    ],
    ["an authorization error", new Error("atomic simulation requested unexpected authorization")],
  ])("exits the watch loop on %s", async (_name, error) => {
    const f = setup({ watch: true });
    f.executor.signAndPersist.mockRejectedValue(error);
    await expect(f.run()).rejects.toThrow(error.message);
    expect(f.executor.signAndPersist).toHaveBeenCalledTimes(1);
    expect(f.hooks.sleep).not.toHaveBeenCalled();
  });

  it("does not retry integrity failures", async () => {
    const f = setup({ watch: true });
    f.executor.verify.mockRejectedValue(new Error("Wasm differs from release"));
    await expect(f.run()).rejects.toThrow(/Wasm differs/);
    expect(f.hooks.sleep).not.toHaveBeenCalled();
  });

  it("keeps ambiguous intent pending and stops", async () => {
    const f = setup({ watch: true });
    f.store.saveSigned(f.attempt);
    f.executor.reconcile.mockRejectedValue(new Error("atomic result is ambiguous"));
    await expect(f.run()).rejects.toThrow(/ambiguous/);
    expect(f.store.pending()).toEqual(f.attempt);
    expect(f.planner.plan).not.toHaveBeenCalled();
  });

  it("stops after on-chain failure instead of paying fees for another attempt", async () => {
    const f = setup({ watch: true });
    f.store.saveSigned(f.attempt);
    f.executor.reconcile.mockImplementationOnce(async () => {
      f.store.finish(f.attempt.hash, "Failed", {});
      return "failed";
    });
    await expect(f.run()).rejects.toThrow(/failed on chain/);
    expect(f.store.get(f.attempt.hash)?.state).toBe("Failed");
    expect(f.planner.plan).not.toHaveBeenCalled();
  });

  it("honors cooldown after confirmation", async () => {
    const f = setup({ watch: true });
    f.store.saveSigned(f.attempt);
    f.store.finish(f.attempt.hash, "Confirmed", {});
    f.hooks.sleep.mockImplementation(async () => {
      f.abort.abort();
    });
    await f.run();
    expect(f.hooks.onEvent).toHaveBeenCalledWith("atomic_cooldown", expect.any(Object));
    expect(f.planner.plan).not.toHaveBeenCalled();
    expect(f.executor.signAndPersist).not.toHaveBeenCalled();
  });
});
