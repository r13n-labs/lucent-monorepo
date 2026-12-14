import { resolve } from "node:path";

import { Contract, Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { scopedRpcPriority } from "../src/shared/stellar/rpc-limiter.js";
import { loadTtlConfig } from "../src/ttl/config/schema.js";
import { createTtlRenewalBatch } from "../src/ttl/domain/renewal-plan.js";
import type { TtlAuditSnapshot, TtlObservation } from "../src/ttl/domain/ttl-target.js";
import type {
  PreparedTtlRenewal,
  TtlRenewalExecutor,
  TtlRenewalSubmission,
} from "../src/ttl/ports/renewal-executor.js";
import type { TtlAuditor } from "../src/ttl/ports/ttl-auditor.js";
import {
  SimulatedTtlProcessCrash,
  TTL_RENEWAL_CHECKPOINTS,
  type TtlRenewalCheckpoint,
} from "../src/ttl/services/fault-injection.js";
import { TtlRenewalExecutionService } from "../src/ttl/services/renewal-execution-service.js";
import { TtlSqliteStore } from "../src/ttl/storage/sqlite-store.js";

const keeper = Keypair.random();

function config(submitEnabled: boolean, overrides: Record<string, string> = {}) {
  return loadTtlConfig({
    LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/local-deployment.json"),
    TTL_EXECUTION_ENABLED: "true",
    TTL_SUBMIT_ENABLED: submitEnabled ? "true" : "false",
    TTL_SIGNER_PUBLIC_KEY: keeper.publicKey(),
    ...(submitEnabled ? { TTL_KEEPER_SECRET: keeper.secret() } : {}),
    TTL_WARNING_LEDGERS: "300",
    TTL_RENEWAL_LEDGERS: "200",
    TTL_CRITICAL_LEDGERS: "100",
    TTL_TARGET_LEDGERS: "1000",
    TTL_CONFIRMATION_POLL_MS: "250",
    TTL_SUBMIT_RPC_TIMEOUT_MS: "250",
    TTL_MAX_TRANSACTION_FEE_STROOPS: "1000000",
    ...overrides,
  });
}

function observation(remainingLedgers: bigint): TtlObservation {
  const key = new Contract(
    "CDMLFMKMMD7MWZP3FKUBZPVHTUEDLSX4BYGYKH4GCESXYHS3IHQ4EIG4",
  ).getFootprint();
  return {
    id: "instance:test-sac",
    kind: "asset_instance",
    ledgerKeyXdr: key.toXDR("base64"),
    contractId: "CDMLFMKMMD7MWZP3FKUBZPVHTUEDLSX4BYGYKH4GCESXYHS3IHQ4EIG4",
    wasmHash: null,
    roles: ["nativeXlmSac"],
    branchIds: ["xlm"],
    expectedWasmHash: null,
    actualWasmHash: null,
    latestLedger: 100n,
    liveUntilLedger: 100n + remainingLedgers,
    remainingLedgers,
    state: remainingLedgers <= 100n ? "critical" : remainingLedgers <= 200n ? "renewal" : "healthy",
  };
}

function snapshot(target: TtlObservation): TtlAuditSnapshot {
  return {
    observedAt: new Date().toISOString(),
    latestLedger: target.latestLedger,
    staticInventoryComplete: true,
    persistentCoverage: "not-implemented",
    productionReady: false,
    blockers: [],
    targets: [target],
  };
}

class FakeAuditor implements TtlAuditor {
  calls = 0;
  constructor(private readonly values: TtlAuditSnapshot[]) {}
  async audit(): Promise<TtlAuditSnapshot> {
    const value = this.values[Math.min(this.calls, this.values.length - 1)];
    this.calls += 1;
    if (!value) throw new Error("fake auditor has no snapshot");
    return value;
  }
}

class FakeRenewalExecutor implements TtlRenewalExecutor {
  readonly sourceAccount = keeper.publicKey();
  signCalls = 0;
  submitCalls = 0;
  accepted = false;
  unacceptedResolution: "pending" | "expired-unobserved" = "pending";

  async getSignerBalance(): Promise<bigint> {
    return 100_000_000n;
  }
  async prepare(batch: ReturnType<typeof createTtlRenewalBatch>): Promise<PreparedTtlRenewal> {
    return {
      batch,
      networkMaximumTtl: 10_000,
      simulationLedger: 101n,
      simulationResultJson: "{}",
      sourceSequence: 1n,
      minTime: 0n,
      maxTime: BigInt(Math.floor(Date.now() / 1_000) + 120),
      inclusionFee: 100n,
      resourceFee: 900n,
      totalFee: 1_000n,
      internal: null,
    };
  }
  async sign() {
    this.signCalls += 1;
    return { envelopeXdr: "AAAA", transactionHash: "ab".repeat(32) };
  }
  async submit(): Promise<TtlRenewalSubmission> {
    this.submitCalls += 1;
    this.accepted = true;
    return {
      status: "PENDING" as const,
      hash: "ab".repeat(32),
      latestLedger: 102n,
      responseJson: "{}",
    };
  }
  async resolveOnce() {
    if (this.accepted) {
      return { status: "confirmed", ledger: 102n, actualFeeStroops: 900n } as const;
    }
    return this.unacceptedResolution === "expired-unobserved"
      ? ({ status: "expired-unobserved" } as const)
      : ({ status: "pending" } as const);
  }
}

function setup(
  submitEnabled: boolean,
  before = observation(100n),
  after = observation(995n),
  snapshots?: TtlAuditSnapshot[],
) {
  const appConfig = config(submitEnabled);
  const auditor = new FakeAuditor(snapshots ?? [snapshot(before), snapshot(after)]);
  const executor = new FakeRenewalExecutor();
  const store = new TtlSqliteStore(":memory:");
  store.initialize(appConfig.deployment);
  const service = new TtlRenewalExecutionService(appConfig, auditor, executor, store);
  const batch = createTtlRenewalBatch(appConfig.runtime.targetLedgers, [observation(100n)]);
  return { appConfig, auditor, executor, store, service, batch };
}

describe("TTL renewal execution service", () => {
  it("queues its re-audit, preparation and submission at execution priority", async () => {
    const seen: Array<[string, string | undefined]> = [];
    class RecordingAuditor extends FakeAuditor {
      override async audit(): Promise<TtlAuditSnapshot> {
        seen.push(["audit", scopedRpcPriority()]);
        return super.audit();
      }
    }
    class RecordingExecutor extends FakeRenewalExecutor {
      override async prepare(batch: ReturnType<typeof createTtlRenewalBatch>) {
        seen.push(["prepare", scopedRpcPriority()]);
        return super.prepare(batch);
      }
      override async sign() {
        seen.push(["sign", scopedRpcPriority()]);
        return super.sign();
      }
      override async submit() {
        seen.push(["submit", scopedRpcPriority()]);
        return super.submit();
      }
      override async resolveOnce() {
        seen.push(["resolveOnce", scopedRpcPriority()]);
        return super.resolveOnce();
      }
    }
    const appConfig = config(true);
    const store = new TtlSqliteStore(":memory:");
    store.initialize(appConfig.deployment);
    const service = new TtlRenewalExecutionService(
      appConfig,
      new RecordingAuditor([snapshot(observation(100n)), snapshot(observation(995n))]),
      new RecordingExecutor(),
      store,
    );
    await service.run(createTtlRenewalBatch(appConfig.runtime.targetLedgers, [observation(100n)]));
    expect(seen.map(([call]) => call)).toEqual(
      expect.arrayContaining(["audit", "prepare", "sign", "submit", "resolveOnce"]),
    );
    expect(seen.filter(([, scope]) => scope !== "execution")).toEqual([]);
    store.close();
  });

  it("persists, submits, resolves, and verifies the postcondition", async () => {
    const { executor, store, service, batch } = setup(true);
    const outcome = await service.run(batch, {}, "ttl-test-attempt");
    expect(outcome).toMatchObject({ mode: "submitted", attempt: { state: "Confirmed" } });
    expect(executor.signCalls).toBe(1);
    expect(executor.submitCalls).toBe(1);
    expect(store.listActiveAttempts(service.networkFingerprint, service.sourceAccount)).toEqual([]);
    store.close();
  });

  it("simulates and persists evidence without signing when submission is disabled", async () => {
    const { executor, store, service, batch } = setup(false);
    const outcome = await service.run(batch, {}, "ttl-simulation-attempt");
    expect(outcome).toMatchObject({
      mode: "simulation-only",
      attempt: { state: "Abandoned", errorClassification: "simulation_only" },
    });
    expect(executor.signCalls).toBe(0);
    expect(executor.submitCalls).toBe(0);
    store.close();
  });

  it("treats an RPC ERROR response as a conclusive pre-ledger rejection", async () => {
    const { executor, store, service, batch } = setup(true);
    executor.submit = async () => ({
      status: "ERROR",
      hash: "ab".repeat(32),
      latestLedger: 102n,
      errorResult: "txMALFORMED",
      responseJson: '{"status":"ERROR","errorResult":"txMALFORMED"}',
    });

    const outcome = await service.run(batch, {}, "ttl-rejected-submission");
    expect(outcome.attempt).toMatchObject({
      state: "Failed",
      submissionStatus: "ERROR",
      errorClassification: "submission_rejected",
      errorMessage: expect.stringContaining("txMALFORMED"),
    });
    expect(store.listActiveAttempts(service.networkFingerprint, service.sourceAccount)).toEqual([]);
    store.close();
  });

  it("keeps proven static renewal available while persistent inventory is incomplete", async () => {
    const target = observation(100n);
    const incomplete = {
      ...snapshot(target),
      persistentCoverage: "incomplete" as const,
      blockers: ["persistent inventory requires a reviewed seed"],
    };
    const appConfig = config(false);
    const executor = new FakeRenewalExecutor();
    const store = new TtlSqliteStore(":memory:");
    store.initialize(appConfig.deployment);
    const service = new TtlRenewalExecutionService(
      appConfig,
      new FakeAuditor([incomplete]),
      executor,
      store,
    );

    await expect(
      service.run(
        createTtlRenewalBatch(appConfig.runtime.targetLedgers, [target]),
        {},
        "ttl-static-with-persistent-gap",
      ),
    ).resolves.toMatchObject({ mode: "simulation-only" });
    store.close();
  });

  it("rejects a persistent target if coverage disappears during preflight", async () => {
    const target = { ...observation(100n), kind: "persistent_contract_data" as const };
    const incomplete = {
      ...snapshot(target),
      persistentCoverage: "incomplete" as const,
      blockers: ["persistent inventory changed"],
    };
    const appConfig = config(false);
    const executor = new FakeRenewalExecutor();
    const store = new TtlSqliteStore(":memory:");
    store.initialize(appConfig.deployment);
    const service = new TtlRenewalExecutionService(
      appConfig,
      new FakeAuditor([incomplete]),
      executor,
      store,
    );

    await expect(
      service.run(
        createTtlRenewalBatch(appConfig.runtime.targetLedgers, [target]),
        {},
        "ttl-persistent-coverage-gap",
      ),
    ).rejects.toThrow(/incomplete inventory coverage/);
    expect(executor.signCalls).toBe(0);
    store.close();
  });

  it("re-audits and refuses a target that moved above the renewal threshold", async () => {
    const { executor, store, service, batch } = setup(true, observation(201n));
    await expect(service.run(batch, {}, "ttl-stale-plan")).rejects.toThrow(/no longer/);
    expect(executor.signCalls).toBe(0);
    expect(store.listRecentAttempts(service.networkFingerprint, service.sourceAccount)).toEqual([]);
    store.close();
  });

  const crashCheckpoints = TTL_RENEWAL_CHECKPOINTS satisfies readonly TtlRenewalCheckpoint[];

  for (const checkpoint of crashCheckpoints) {
    it(`recovers safely after ${checkpoint}`, async () => {
      const before = observation(100n);
      const after = observation(995n);
      const { appConfig, auditor, executor, store, service, batch } = setup(true, before, after, [
        snapshot(before),
        snapshot(before),
        snapshot(after),
      ]);
      if (checkpoint === "ttl-send-started") {
        executor.unacceptedResolution = "expired-unobserved";
      }
      await expect(
        service.run(
          batch,
          {
            afterDurableCheckpoint(current) {
              if (current === checkpoint) throw new SimulatedTtlProcessCrash(current);
            },
          },
          "ttl-chaos-attempt",
        ),
      ).rejects.toThrow(SimulatedTtlProcessCrash);

      const restarted = new TtlRenewalExecutionService(appConfig, auditor, executor, store);
      const recovered = await restarted.run(batch, {}, "ttl-chaos-attempt");
      const restartedBeforeSigning = ["ttl-created", "ttl-simulating", "ttl-simulated"].includes(
        checkpoint,
      );
      const expectedState = checkpoint === "ttl-send-started" ? "ExpiredUnobserved" : "Confirmed";
      expect(recovered).toMatchObject({
        mode: restartedBeforeSigning ? "submitted" : "recovery",
        attempt: { state: expectedState },
      });
      expect(executor.signCalls).toBeLessThanOrEqual(1);
      expect(executor.submitCalls).toBeLessThanOrEqual(1);
      if (restartedBeforeSigning) {
        expect(store.getAttempt("ttl-chaos-attempt")).toMatchObject({
          state: "Abandoned",
          errorClassification: "safe_startup_recovery",
        });
        expect(recovered.attempt.id).toBe("ttl-chaos-attempt:retry-1");
      }
      if (expectedState === "Confirmed") {
        expect(recovered.attempt.actualFeeStroops).toBe(900n);
      }
      store.close();
    });
  }

  it("abandons a crashed unsigned simulation before safely retrying", async () => {
    const { executor, store, service, batch } = setup(false, observation(100n), observation(100n));
    await expect(
      service.run(
        batch,
        {
          afterDurableCheckpoint: (checkpoint) => {
            if (checkpoint === "ttl-simulating") throw new Error("simulated crash");
          },
        },
        "ttl-crashed-simulation",
      ),
    ).rejects.toThrow(/simulated crash/);

    const outcome = await service.run(batch, {}, "ttl-retried-simulation");
    expect(outcome).toMatchObject({
      mode: "simulation-only",
      attempt: { id: "ttl-retried-simulation", state: "Abandoned" },
    });
    expect(store.getAttempt("ttl-crashed-simulation")).toMatchObject({
      state: "Abandoned",
      errorClassification: "safe_startup_recovery",
    });
    expect(executor.signCalls).toBe(0);
    expect(executor.submitCalls).toBe(0);
    store.close();
  });

  it("retries the TTL postcondition while a read RPC is lagging", async () => {
    const appConfig = config(true);
    const auditor = new FakeAuditor([
      snapshot(observation(100n)),
      snapshot(observation(100n)),
      snapshot(observation(995n)),
    ]);
    const executor = new FakeRenewalExecutor();
    const store = new TtlSqliteStore(":memory:");
    store.initialize(appConfig.deployment);
    const service = new TtlRenewalExecutionService(appConfig, auditor, executor, store);
    const batch = createTtlRenewalBatch(appConfig.runtime.targetLedgers, [observation(100n)]);

    const outcome = await service.run(batch, {}, "ttl-lagged-postcondition");
    expect(outcome.attempt.state).toBe("Confirmed");
    expect(auditor.calls).toBe(3);
    store.close();
  });

  it("blocks signing when exact simulated fees would cross the rolling emergency budget", async () => {
    const appConfig = config(true, {
      TTL_MAX_TRANSACTION_FEE_STROOPS: "1000",
      TTL_EMERGENCY_BUDGET_STROOPS: "1000",
    });
    const target = observation(100n);
    const batch = createTtlRenewalBatch(appConfig.runtime.targetLedgers, [target]);
    const store = new TtlSqliteStore(":memory:");
    store.initialize(appConfig.deployment);
    const previous = store.createAttempt({
      id: "prior-fee",
      networkFingerprint: "prior-network",
      sourceAccount: "prior-source",
      batch,
      preflight: {},
    });
    store.transitionAttempt(previous.id, "Simulating");
    store.transitionAttempt(previous.id, "Simulated", {
      simulationLedger: 90n,
      sourceSequence: 1n,
      minTime: 0n,
      maxTime: 2_000_000_000n,
      inclusionFee: 100n,
      resourceFee: 400n,
      totalFee: 500n,
    });
    store.transitionAttempt(previous.id, "Signed", {
      signedEnvelopeXdr: "AAAA",
      transactionHash: "ef".repeat(32),
    });
    store.transitionAttempt(previous.id, "SendStarted");
    store.transitionAttempt(previous.id, "Failed", { actualFeeStroops: 500n });
    const executor = new FakeRenewalExecutor();
    const service = new TtlRenewalExecutionService(
      appConfig,
      new FakeAuditor([snapshot(target)]),
      executor,
      store,
    );

    await expect(service.run(batch, {}, "over-budget")).rejects.toThrow(/emergency budget/);
    expect(executor.signCalls).toBe(0);
    expect(store.getAttempt("over-budget")).toMatchObject({ state: "Failed" });
    store.close();
  });
});
