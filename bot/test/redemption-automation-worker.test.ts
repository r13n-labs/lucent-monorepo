import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import type { RedemptionAttempt } from "../src/redemption/domain/attempt.js";
import { RATE_SCALE, routeRedemption } from "../src/redemption/domain/routing.js";
import { RedemptionMetrics } from "../src/redemption/observability/metrics.js";
import type { PreparedRedemption } from "../src/redemption/ports/redemption-executor.js";
import type { RedemptionSnapshot } from "../src/redemption/ports/redemption-reader.js";
import {
  RedemptionAutomationWorker,
  type RedemptionExecutionRunner,
} from "../src/redemption/services/automation-worker.js";
import {
  RedemptionPolicyRejectedError,
  type RedemptionExecutionHooks,
  type RedemptionExecutionOutcome,
} from "../src/redemption/services/execution-service.js";
import { RedemptionSqliteStore } from "../src/redemption/storage/sqlite-store.js";

const directories: string[] = [];
const nowMs = Date.parse("2026-09-07T00:00:05.000Z");

function config(path: string, minimumProfit = "100000") {
  return loadRedemptionConfig({
    LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/local-deployment.json"),
    REDEMPTION_REDEEMER_SECRET: Keypair.random().secret(),
    REDEMPTION_EXECUTION_ENABLED: "true",
    REDEMPTION_SUBMIT_ENABLED: "true",
    REDEMPTION_AUTOMATION_ENABLED: "true",
    REDEMPTION_OPERATOR_TOKEN: "operator-token-that-is-at-least-32-characters",
    REDEMPTION_DATA_PATH: path,
    REDEMPTION_INVENTORY_COST_BPS: "9000",
    REDEMPTION_MIN_PROFIT_BASE_UNITS: minimumProfit,
  });
}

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
    observedAt: "2026-09-07T00:00:05.000Z",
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

function attempt(state: RedemptionAttempt["state"]): RedemptionAttempt {
  return {
    id: "attempt-1",
    networkFingerprint: "network",
    sourceAccount: "source",
    amount: 10_000_000n,
    maximumFee: RATE_SCALE / 20n,
    state,
    preflightJson: "{}",
    simulationLedger: 123n,
    simulationResultJson: "{}",
    signedEnvelopeXdr: "AAAA",
    transactionHash: "hash",
    sourceSequence: 1n,
    maxTime: 2_000_000_000n,
    totalFee: 1_000_000n,
    actualFeeStroops: null,
    sendStartedAt: null,
    submissionStatus: "PENDING",
    submissionResponseJson: "{}",
    result:
      state === "Confirmed"
        ? {
            requestedDebt: 10_000_000n,
            allocatedDebt: 10_000_000n,
            redeemedDebt: 10_000_000n,
            collateralSent: 60_000_000n,
            collateralFee: 500_000n,
            branchesUsed: 1,
          }
        : null,
    confirmedLedger: state === "Confirmed" ? 124n : null,
    errorClassification: null,
    errorMessage: null,
    createdAt: "2026-09-07T00:00:05.000Z",
    updatedAt: "2026-09-07T00:00:05.000Z",
    completedAt: state === "Confirmed" ? "2026-09-07T00:00:05.000Z" : null,
  };
}

class FakeExecution implements RedemptionExecutionRunner {
  readonly networkFingerprint = "network";
  readonly sourceAccount = "source";
  runCalls = 0;
  authorizationCalls = 0;

  constructor(private readonly value: RedemptionSnapshot) {}

  async recoverActive(): Promise<RedemptionAttempt | null> {
    return null;
  }

  async run(hooks: RedemptionExecutionHooks = {}): Promise<RedemptionExecutionOutcome> {
    this.runCalls += 1;
    await hooks.validateSnapshot?.({
      snapshot: this.value,
      signerBalance: 100_000_000n,
      starUsdBalance: 20_000_000n,
    });
    const prepared: PreparedRedemption = {
      amount: 10_000_000n,
      maximumFee: RATE_SCALE / 20n,
      maxIterations: 1,
      simulationLedger: 123n,
      simulationResultJson: "{}",
      projectedResult: {
        requestedDebt: 10_000_000n,
        allocatedDebt: 10_000_000n,
        redeemedDebt: 10_000_000n,
        collateralSent: 60_000_000n,
        collateralFee: 500_000n,
        branchesUsed: 1,
      },
      sourceSequence: 1n,
      minTime: 0n,
      maxTime: 2_000_000_000n,
      inclusionFee: 100n,
      resourceFee: 999_900n,
      totalFee: 1_000_000n,
      internal: null,
    };
    await hooks.validatePrepared?.({
      snapshot: this.value,
      prepared,
      signerBalance: 100_000_000n,
      starUsdBalance: 20_000_000n,
    });
    this.authorizationCalls += 1;
    await hooks.authorizeSubmission?.();
    return {
      mode: "submitted",
      attempt: attempt("Confirmed"),
      projected: prepared.projectedResult,
      evidence: null,
    };
  }
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("redemption automation worker", () => {
  it("starts paused and consumes exactly one approval only at submission", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-redemption-automation-"));
    directories.push(directory);
    const appConfig = config(join(directory, "state.sqlite"));
    const store = new RedemptionSqliteStore(appConfig.runtime.dataPath);
    const execution = new FakeExecution(snapshot(appConfig.deployment.nativeXlmSac));
    const metrics = new RedemptionMetrics("local", appConfig.runtime.maximumFee);
    const worker = new RedemptionAutomationWorker(
      appConfig,
      execution,
      store,
      metrics,
      { info: () => undefined, warn: () => undefined, error: () => undefined },
      undefined,
      () => nowMs,
    );

    await worker.tick();
    expect(execution.runCalls).toBe(0);
    expect(worker.status()).toMatchObject({
      paused: true,
      approvalPending: false,
      policyReady: false,
    });

    worker.resume();
    await worker.tick();
    expect(execution.runCalls).toBe(0);
    worker.approveOnce();
    await worker.tick();
    expect(execution.runCalls).toBe(1);
    expect(execution.authorizationCalls).toBe(1);
    expect(store.getControl().approvalPending).toBe(false);
    expect(worker.status()).toMatchObject({
      latestAttemptId: "attempt-1",
      latestAttemptState: "Confirmed",
      lastError: null,
    });

    await worker.tick();
    expect(execution.runCalls).toBe(1);
    store.close();
  });

  it("preserves approval when the exact fee makes the redemption unprofitable", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-redemption-policy-"));
    directories.push(directory);
    const appConfig = config(join(directory, "state.sqlite"), "2900000");
    const store = new RedemptionSqliteStore(appConfig.runtime.dataPath);
    const execution = new FakeExecution(snapshot(appConfig.deployment.nativeXlmSac));
    const worker = new RedemptionAutomationWorker(
      appConfig,
      execution,
      store,
      new RedemptionMetrics("local", appConfig.runtime.maximumFee),
      { info: () => undefined, warn: () => undefined, error: () => undefined },
      undefined,
      () => nowMs,
    );
    worker.resume();
    worker.approveOnce();

    await worker.tick();

    expect(execution.runCalls).toBe(1);
    expect(execution.authorizationCalls).toBe(0);
    expect(store.getControl().approvalPending).toBe(true);
    expect(worker.status().policyBlockers).toContain(
      "projected redemption profit is below the configured minimum",
    );
    expect(worker.status().nextEvaluationAt).toBe("2026-09-07T00:01:05.000Z");
    await worker.tick();
    expect(execution.runCalls).toBe(1);
    store.close();
  });
  it.each([
    { error: new Error("temporary RPC failure"), expectedError: "temporary RPC failure" },
    {
      error: new RedemptionPolicyRejectedError("temporary policy rejection", ["policy changed"]),
      expectedError: null,
    },
  ])(
    "allows a fresh policy evaluation after $error without requiring confirmation",
    async ({ error, expectedError }) => {
      const directory = mkdtempSync(join(tmpdir(), "lucent-redemption-retry-"));
      directories.push(directory);
      const appConfig = config(join(directory, "state.sqlite"));
      appConfig.runtime.policyRetryMs = 1_000;
      const store = new RedemptionSqliteStore(appConfig.runtime.dataPath);
      const execution = new FakeExecution(snapshot(appConfig.deployment.nativeXlmSac));
      const original = execution.run.bind(execution);
      vi.spyOn(execution, "run")
        .mockRejectedValueOnce(error)
        .mockImplementation(async (hooks) => {
          const outcome = await original(hooks);
          return { ...outcome, mode: "simulation-only", attempt: attempt("Abandoned") };
        });
      let clock = nowMs;
      const worker = new RedemptionAutomationWorker(
        appConfig,
        execution,
        store,
        new RedemptionMetrics("local", appConfig.runtime.maximumFee),
        { info: () => undefined, warn: () => undefined, error: () => undefined },
        undefined,
        () => clock,
      );
      worker.resume();
      worker.approveOnce();
      await worker.tick();
      expect(worker.status().lastError).toBe(expectedError);
      clock += 1_001;
      await worker.tick();
      worker.approveOnce();
      expect(worker.status()).toMatchObject({
        latestAttemptState: "Abandoned",
        lastError: null,
        policyReady: true,
        lastSuccessAt: null,
      });
      store.close();
    },
  );
});
