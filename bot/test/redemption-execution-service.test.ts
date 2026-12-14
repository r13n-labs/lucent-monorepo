import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import { RedemptionResourceError } from "../src/redemption/domain/batching.js";
import { RATE_SCALE, routeRedemption } from "../src/redemption/domain/routing.js";
import type {
  PreparedRedemption,
  RedemptionExecutor,
  RedemptionResolutionInput,
} from "../src/redemption/ports/redemption-executor.js";
import type {
  RedemptionReader,
  RedemptionSnapshot,
} from "../src/redemption/ports/redemption-reader.js";
import {
  RedemptionExecutionService,
  RedemptionPolicyRejectedError,
} from "../src/redemption/services/execution-service.js";
import type { DurableExecutionCheckpoint } from "../src/redemption/services/fault-injection.js";
import { SimulatedProcessCrash } from "../src/redemption/services/fault-injection.js";
import { RedemptionSqliteStore } from "../src/redemption/storage/sqlite-store.js";
import { scopedRpcPriority } from "../src/shared/stellar/rpc-limiter.js";

const directories: string[] = [];

function snapshot(nativeSac: string): RedemptionSnapshot {
  const amount = 10_000_000n;
  const branch = {
    id: "xlm",
    token: nativeSac,
    active: true,
    redeemable: true,
    totalDebt: 1_000_000_000n,
    unbackedDebt: 1_000_000_000n,
    price: RATE_SCALE / 5n,
    feeFloor: RATE_SCALE / 200n,
    target: {
      troveId: 1,
      status: "Active" as const,
      entireCollateral: 1_000_000_000n,
      entireDebt: 1_000_000_000n,
      annualInterestRate: RATE_SCALE / 20n,
      collateralRatio: 2n * RATE_SCALE,
      eligible: true,
    },
  };
  return {
    observedAt: new Date().toISOString(),
    ledger: 123n,
    ledgerStart: 123n,
    ledgerEnd: 123n,
    ledgerSpan: 0,
    registry: "registry",
    registryVersion: 9,
    expectedRegistryVersion: 9,
    registryVersionSupported: true,
    starUsd: "starUSD",
    starUsdMatchesDeployment: true,
    tokens: [nativeSac],
    topologyMatchesDeployment: true,
    baseRate: 0n,
    decayedBaseRate: 0n,
    iterationLimit: 1,
    routing: routeRedemption(amount, [branch]),
    branches: [
      {
        ...branch,
        branchManager: "manager",
        registeredBranchMatchesDeployment: true,
        redemptionRate: RATE_SCALE / 100n,
        allocation: amount,
      },
    ],
    projection: {
      redeemedDebt: amount,
      collateralSent: 60_000_000n,
      collateralFee: 500_000n,
      branchesUsed: 1,
      iterations: 1,
      targetBranchId: "xlm",
      targetTroveId: 1,
    },
    blockedReasons: [],
  };
}

class FakeReader implements RedemptionReader {
  calls = 0;
  constructor(private readonly value: RedemptionSnapshot) {}
  async readSnapshot(): Promise<RedemptionSnapshot> {
    this.calls += 1;
    return this.value;
  }
}

class FakeExecutor implements RedemptionExecutor {
  readonly sourceAccount = Keypair.random().publicKey();
  verifyCalls = 0;
  signCalls = 0;
  submitCalls = 0;
  returnMissingResult = false;
  accepted = false;

  constructor(private readonly prepared: PreparedRedemption) {}

  async verifyDeployment(): Promise<void> {
    this.verifyCalls += 1;
  }
  async getSignerBalance(): Promise<bigint> {
    return 100_000_000n;
  }
  async getStarUsdBalance(): Promise<bigint> {
    return 20_000_000n;
  }
  async prepare(): Promise<PreparedRedemption> {
    return this.prepared;
  }
  async sign() {
    this.signCalls += 1;
    return { envelopeXdr: "AAAA", transactionHash: "ab".repeat(32) };
  }
  async submit() {
    this.submitCalls += 1;
    this.accepted = true;
    return {
      status: "PENDING" as const,
      hash: "ab".repeat(32),
      latestLedger: 124n,
      responseJson: "{}",
    };
  }
  async resolveOnce(_attempt: RedemptionResolutionInput) {
    if (!this.accepted) return { status: "expired-unobserved" as const };
    return {
      status: "confirmed" as const,
      ledger: 124n,
      result: this.returnMissingResult ? null : this.prepared.projectedResult,
      actualFeeStroops: 500_000n,
    };
  }
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function setup(environment: NodeJS.ProcessEnv = {}) {
  const directory = mkdtempSync(join(tmpdir(), "lucent-redemption-execution-"));
  directories.push(directory);
  const config = loadRedemptionConfig({
    LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/local-deployment.json"),
    REDEMPTION_REDEEMER_SECRET: Keypair.random().secret(),
    REDEMPTION_EXECUTION_ENABLED: "true",
    REDEMPTION_SUBMIT_ENABLED: "true",
    REDEMPTION_DATA_PATH: join(directory, "state.sqlite"),
    ...environment,
  });
  const value = snapshot(config.deployment.nativeXlmSac);
  const prepared: PreparedRedemption = {
    amount: config.runtime.amount,
    maximumFee: config.runtime.maximumFee,
    maxIterations: 1,
    simulationLedger: 124n,
    simulationResultJson: "{}",
    projectedResult: {
      requestedDebt: config.runtime.amount,
      allocatedDebt: config.runtime.amount,
      redeemedDebt: config.runtime.amount,
      collateralSent: 60_000_000n,
      collateralFee: 500_000n,
      branchesUsed: 1,
    },
    sourceSequence: 1n,
    minTime: 0n,
    maxTime: BigInt(Math.floor(Date.now() / 1_000) + 120),
    inclusionFee: 100n,
    resourceFee: 999_900n,
    totalFee: 1_000_000n,
    internal: null,
  };
  const reader = new FakeReader(value);
  const executor = new FakeExecutor(prepared);
  const store = new RedemptionSqliteStore(config.runtime.dataPath);
  const service = new RedemptionExecutionService(config, reader, executor, store);
  return { config, reader, executor, store, service };
}

describe("redemption execution service", () => {
  it("queues its re-reads, preparation and submission at execution priority", async () => {
    const { config, reader, executor, store } = setup();
    const seen: Array<[string, string | undefined]> = [];
    class RecordingReader extends FakeReader {
      override async readSnapshot(): Promise<RedemptionSnapshot> {
        seen.push(["readSnapshot", scopedRpcPriority()]);
        return super.readSnapshot();
      }
    }
    class RecordingExecutor extends FakeExecutor {
      override async verifyDeployment(): Promise<void> {
        seen.push(["verifyDeployment", scopedRpcPriority()]);
        return super.verifyDeployment();
      }
      override async prepare(): Promise<PreparedRedemption> {
        seen.push(["prepare", scopedRpcPriority()]);
        return super.prepare();
      }
      override async sign() {
        seen.push(["sign", scopedRpcPriority()]);
        return super.sign();
      }
      override async submit() {
        seen.push(["submit", scopedRpcPriority()]);
        return super.submit();
      }
      override async resolveOnce(attempt: RedemptionResolutionInput) {
        seen.push(["resolveOnce", scopedRpcPriority()]);
        return super.resolveOnce(attempt);
      }
    }
    const prepared = await executor.prepare();
    const service = new RedemptionExecutionService(
      config,
      new RecordingReader(await reader.readSnapshot()),
      new RecordingExecutor(prepared),
      store,
    );
    expect(scopedRpcPriority()).toBeUndefined();
    await service.run();
    expect(seen.map(([call]) => call)).toEqual(
      expect.arrayContaining(["readSnapshot", "verifyDeployment", "prepare", "sign", "submit"]),
    );
    expect(seen.filter(([, scope]) => scope !== "execution")).toEqual([]);
    store.close();
  });

  it("uses the projected trove count and accepts a smaller simulated batch", async () => {
    const { reader, executor, store, service } = setup();
    const snapshot = await reader.readSnapshot();
    snapshot.iterationLimit = 0xffff_ffff;
    snapshot.projection!.iterations = 12;
    const prepared = await executor.prepare();
    const prepare = vi
      .spyOn(executor, "prepare")
      .mockRejectedValueOnce(new RedemptionResourceError("RESOURCE_LIMIT_EXCEEDED"))
      .mockResolvedValue({ ...prepared, maxIterations: 6 });
    await service.run();
    expect(prepare.mock.calls).toEqual(
      [12, 6].map((n) => [prepared.amount, prepared.maximumFee, n]),
    );
    expect(executor.signCalls).toBe(1);
    store.close();
  });

  it("uses the explicitly selected amount instead of changed fixed configuration during execution and recovery", async () => {
    const { config, reader, executor, store, service } = setup();
    config.runtime.amount = 99999999n;
    const outcome = await service.run({}, "selected-amount", 10000000n);
    expect(outcome.attempt.state).toBe("Confirmed");
    expect(outcome.attempt.amount).toBe(10000000n);
    config.runtime.amount = 500000n;
    expect((await service.run({}, "selected-amount", 10000000n)).attempt.id).toBe(
      "selected-amount",
    );
    expect(executor.signCalls).toBe(1);
    expect(reader.calls).toBe(3);
    await expect(service.run({}, "selected-amount", 500000n)).rejects.toThrow(/does not match/);
    store.close();
  });

  it("requotes after deployment verification and confirms a persisted signed attempt", async () => {
    const { reader, executor, store, service } = setup();
    const hooks: string[] = [];
    const outcome = await service.run({
      validateSnapshot: () => {
        hooks.push("snapshot");
      },
      validatePrepared: () => {
        hooks.push("prepared");
      },
      authorizeSubmission: () => {
        hooks.push("authorized");
      },
    });

    expect(hooks).toEqual(["snapshot", "prepared", "authorized"]);
    expect(reader.calls).toBe(3);
    expect(executor.verifyCalls).toBe(1);
    expect(executor.signCalls).toBe(1);
    expect(executor.submitCalls).toBe(1);
    expect(outcome).toMatchObject({ mode: "submitted", attempt: { state: "Confirmed" } });
    expect(outcome.attempt.signedEnvelopeXdr).toBe("AAAA");
    expect(store.listActive(service.networkFingerprint, service.sourceAccount)).toEqual([]);
    store.close();
  });

  it("records a post-simulation policy rejection without signing", async () => {
    const { executor, store, service } = setup();
    await expect(
      service.run({
        validatePrepared: () => {
          throw new RedemptionPolicyRejectedError("not profitable", ["not profitable"]);
        },
      }),
    ).rejects.toThrow(/not profitable/);

    expect(executor.signCalls).toBe(0);
    expect(store.listRecent(service.networkFingerprint, service.sourceAccount, 1)[0]).toMatchObject(
      {
        state: "PolicyRejected",
        errorClassification: "policy_rejected",
      },
    );
    store.close();
  });

  it("does not mutate a live recovery record from a simulation-only process", async () => {
    const { config, store, service } = setup({ REDEMPTION_SUBMIT_ENABLED: "false" });
    const active = store.create({
      id: "live-attempt",
      networkFingerprint: service.networkFingerprint,
      sourceAccount: service.sourceAccount,
      amount: config.runtime.amount,
      maximumFee: config.runtime.maximumFee,
      preflight: {},
    });

    await expect(service.run()).rejects.toThrow(/simulation-only process cannot mutate/);
    expect(store.get(active.id)?.state).toBe("Created");
    store.close();
  });

  it("keeps a confirmed transaction ambiguous when its result cannot be decoded", async () => {
    const { executor, store, service } = setup();
    executor.returnMissingResult = true;

    const outcome = await service.run();

    expect(outcome.attempt).toMatchObject({
      state: "Ambiguous",
      errorClassification: "confirmed_result_missing",
      confirmedLedger: 124n,
    });
    expect(store.listActive(service.networkFingerprint, service.sourceAccount)).toHaveLength(1);
    store.close();
  });

  it("does not let a terminal stable ID hide a different active attempt", async () => {
    const { config, store, service } = setup();
    const terminal = await service.run({}, "terminal-attempt");
    expect(terminal.attempt.state).toBe("Confirmed");
    const active = store.create({
      id: "different-active-attempt",
      networkFingerprint: service.networkFingerprint,
      sourceAccount: service.sourceAccount,
      amount: config.runtime.amount,
      maximumFee: config.runtime.maximumFee,
      preflight: {},
    });

    const repeated = await service.run({}, terminal.attempt.id);

    expect(repeated.attempt.id).toBe(terminal.attempt.id);
    expect(store.get(active.id)?.state).toBe("Abandoned");
    store.close();
  });

  const crashCheckpoints = [
    "redemption-created",
    "redemption-simulating",
    "redemption-simulated",
    "redemption-signed",
    "redemption-send-started",
    "redemption-network-accepted",
    "redemption-submitted",
    "redemption-confirmed",
  ] as const satisfies readonly DurableExecutionCheckpoint[];

  for (const checkpoint of crashCheckpoints) {
    it(`recovers safely after ${checkpoint}`, async () => {
      const { config, reader, executor, store, service } = setup();
      await expect(
        service.run(
          {
            afterDurableCheckpoint(current) {
              if (current === checkpoint) throw new SimulatedProcessCrash(current);
            },
          },
          "chaos-attempt",
        ),
      ).rejects.toThrow(SimulatedProcessCrash);

      const restarted = new RedemptionExecutionService(config, reader, executor, store);
      const recovered = await restarted.run({}, "chaos-attempt");
      const expectedState = [
        "redemption-created",
        "redemption-simulating",
        "redemption-simulated",
      ].includes(checkpoint)
        ? "Abandoned"
        : checkpoint === "redemption-send-started"
          ? "ExpiredUnobserved"
          : "Confirmed";
      expect(recovered.attempt.state).toBe(expectedState);
      expect(executor.submitCalls).toBeLessThanOrEqual(1);
      if (expectedState === "Confirmed") {
        expect(recovered.attempt.actualFeeStroops).toBe(500_000n);
      }
      store.close();
    });
  }
});
