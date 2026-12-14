import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig, NormalizedBranch } from "../src/liquidation/config/types.js";
import { BotMetrics } from "../src/liquidation/observability/metrics.js";
import type {
  LiquidationExecutor,
  PreparedLiquidation,
  SignedLiquidation,
  SubmissionResult,
  TransactionResolution,
} from "../src/liquidation/ports/liquidation-executor.js";
import {
  ContractCompatibilityError,
  LiquidationPreparationError,
} from "../src/liquidation/ports/liquidation-executor.js";
import type {
  BranchPolicy,
  LucentReader,
  SortedTroveIds,
} from "../src/liquidation/ports/lucent-reader.js";
import { AttemptRecoveryWorker } from "../src/liquidation/services/attempt-recovery-worker.js";
import { LiquidationWorker } from "../src/liquidation/services/liquidation-worker.js";
import { Reconciler } from "../src/liquidation/services/reconciler.js";
import { SqliteStore } from "../src/liquidation/storage/sqlite-store.js";
import { createTroveSnapshot } from "../src/shared/domain/precision.js";
import { AlertManager } from "../src/shared/observability/alert-manager.js";
import { scopedRpcPriority } from "../src/shared/stellar/rpc-limiter.js";
import { branch, policy } from "./helpers.js";

const sourceAccount = "GAOOEZW2KCYC34NQAXCPCYIHW2BKKVBODVOXGNGYEHLJ4OIU5O7HYBGM";
const directories: string[] = [];

class FakeReader implements LucentReader {
  policyValue = policy;

  async readBranchPolicy(_branch: NormalizedBranch): Promise<BranchPolicy> {
    return this.policyValue;
  }

  async readSortedTroveIds(_branch: NormalizedBranch, _maxNodes: number): Promise<SortedTroveIds> {
    return { ids: [1], declaredSize: 1n };
  }

  async readLatestTrove(_branch: NormalizedBranch, troveId: number) {
    return {
      id: troveId,
      status: "Active" as const,
      entireCollateral: 90n,
      entireDebt: 100n,
      annualInterestRate: 0n,
      updatedAt: 1n,
    };
  }
}

class FakeExecutor implements LiquidationExecutor {
  readonly sourceAccount: string | null;

  constructor(account: string | null = sourceAccount) {
    this.sourceAccount = account;
  }

  submissions = 0;
  resolutions: TransactionResolution[] = [
    {
      status: "confirmed",
      ledger: 124n,
      totals: {
        debtOffset: 100n,
        debtRedistributed: 0n,
        collateralToStabilityPool: 89n,
        collateralRedistributed: 0n,
        collateralSurplus: 0n,
        collateralCompensation: 1n,
        trovesLiquidated: 1,
      },
    },
  ];

  async verifyBranch(_branch: NormalizedBranch): Promise<void> {}

  async getSignerBalance(_source: string): Promise<bigint> {
    return 1_000_000_000n;
  }

  async prepare(branchValue: NormalizedBranch, troveIds: number[]): Promise<PreparedLiquidation> {
    return {
      branchId: branchValue.id,
      troveIds,
      simulationLedger: 123n,
      simulationResultJson: '{"status":"success"}',
      sourceSequence: 10n,
      minTime: 0n,
      maxTime: 2_000_000_000n,
      inclusionFee: 120n,
      resourceFee: 1_000n,
      totalFee: 1_120n,
      internal: {},
    };
  }

  async sign(_prepared: PreparedLiquidation): Promise<SignedLiquidation> {
    return { envelopeXdr: "signed-xdr", transactionHash: "a".repeat(64) };
  }

  async submit(_signedEnvelopeXdr: string): Promise<SubmissionResult> {
    this.submissions += 1;
    return {
      status: "PENDING",
      hash: "a".repeat(64),
      latestLedger: 123n,
      responseJson: '{"status":"PENDING"}',
    };
  }

  async resolveOnce(): Promise<TransactionResolution> {
    return this.resolutions.shift() ?? { status: "pending" };
  }
}

class FeeRejectingExecutor extends FakeExecutor {
  override async prepare(): Promise<PreparedLiquidation> {
    throw new LiquidationPreparationError(
      "transaction fee exceeds configured cap",
      "fee_cap_exceeded",
    );
  }
}

class ProtocolRejectingExecutor extends FakeExecutor {
  preparations = 0;

  override async prepare(): Promise<PreparedLiquidation> {
    this.preparations += 1;
    throw new LiquidationPreparationError(
      "liquidation simulation rejected: CannotRedistribute (#24)",
      "cannot_redistribute",
    );
  }
}

class RestorationRejectingExecutor extends FakeExecutor {
  preparations = 0;

  override async prepare(): Promise<PreparedLiquidation> {
    this.preparations += 1;
    throw new LiquidationPreparationError(
      "simulation requires archived contract state restoration",
      "state_restoration_required",
    );
  }
}

class AmbiguousSubmitExecutor extends FakeExecutor {
  override async submit(_signedEnvelopeXdr: string): Promise<SubmissionResult> {
    this.submissions += 1;
    throw new Error("submit transport disconnected after request write");
  }
}

class IncompatibleExecutor extends FakeExecutor {
  override async verifyBranch(): Promise<void> {
    throw new ContractCompatibilityError("BranchManager deployed Wasm hash is not approved");
  }
}

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "lucent-worker-test-"));
  directories.push(directory);
  const dataPath = join(directory, "state.sqlite");
  const store = new SqliteStore(dataPath);
  store.registerBranch(branch, "fingerprint");
  const reader = new FakeReader();
  const trove = createTroveSnapshot({
    branchId: branch.id,
    trove: {
      id: 1,
      status: "Active",
      entireCollateral: 90n,
      entireDebt: 100n,
      annualInterestRate: 0n,
      updatedAt: 1n,
    },
    price: policy.effectivePrice,
    minimumCollateralRatio: policy.risk.minimumCollateralRatio,
    warningRatioBps: 11_000n,
    sourceLedger: policy.ledger,
  });
  store.saveReconciliation({
    branch,
    policy,
    compatibility: "read-compatible",
    troves: [trove],
    reconciledAt: new Date().toISOString(),
  });
  const config: AppConfig = {
    runtime: {
      environment: "local",
      deploymentFile: "fixture.json",
      viewerPublicKey: sourceAccount,
      executionEnabled: true,
      allowTestnetExecution: false,
      liquidatorSecret: "test-only",
      dataPath,
      pollIntervalMs: 60_000,
      reconcileIntervalMs: 300_000,
      rpcProbeIntervalMs: 30_000,
      rpcLimiter: {
        maxConcurrency: 4,
        requestsPerSecond: 5,
        queueTimeoutMs: 15_000,
        executionQueueTimeoutMs: 3_000,
        readRetries: 2,
      },
      eventPageSize: 200,
      eventReplayMaxPages: 50,
      maxEventLagLedgers: 20n,
      workerRestartBaseMs: 1_000,
      workerRestartMaxMs: 60_000,
      maxTraversalNodes: 100,
      readConcurrency: 2,
      warningRatioBps: 11_000n,
      transactionTimeoutSeconds: 1,
      authLedgerTtl: 100,
      minimumInclusionFeeStroops: 100n,
      inclusionFeePercentile: null,
      inclusionFeeMultiplierBps: 10_000n,
      inclusionFeeFlatStroops: 0n,
      maximumTransactionFeeStroops: 10_000_000n,
      minimumSignerBalanceStroops: 50_000_000n,
      signerLeaseSeconds: 30,
      resolutionRpcQuorum: 1,
      confirmationPollMs: 1,
      fastMode: false,
      port: 3_000,
      host: "127.0.0.1",
      logLevel: "silent",
      alertCooldownMs: 60_000,
      lokiHost: null,
      lokiLevel: "info",
      lokiBasicAuth: null,
      botTelegramToken: null,
      telegramAdminChatIds: [],
      logTelegramToken: null,
      logTelegramChatId: null,
      rpcHeaders: {},
      lens: null,
      submitRpcHeaders: {},
    },
    deployment: {
      schemaVersion: 1,
      environment: "local",
      manifestPath: "fixture.json",
      manifestFingerprint: "fingerprint",
      sourceCommit: null,
      networkName: "local",
      networkPassphrase: "Standalone Network ; February 2017",
      rpcUrls: ["http://localhost:8000/soroban/rpc"],
      submitRpcUrl: "http://localhost:8000/soroban/rpc",
      horizonUrl: "http://localhost:8000",
      collateralRegistry: branch.contracts.collateralRegistry,
      nativeXlmSac: branch.collateralSac,
      starUsd: {
        sac: "CAM75OR734B5P5ARAA4J4RYRBQCCS63L5OKZE4VTYH553HDCOE63BEWV",
        code: null,
        issuer: null,
        decimals: 7,
      },
      branches: [branch],
    },
  };
  const metrics = new BotMetrics("local");
  const reconciler = new Reconciler(reader, store, 2, 100, 11_000n);
  const app = Fastify({ logger: false });
  return { config, store, reader, metrics, reconciler, app };
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Records the RPC priority scope every call of a stand-in for the RPC-backed ports ran under. */
const priorities: Array<[string, string | undefined]> = [];

class PriorityRecordingReader extends FakeReader {
  override async readBranchPolicy(value: NormalizedBranch): Promise<BranchPolicy> {
    priorities.push(["readBranchPolicy", scopedRpcPriority()]);
    return super.readBranchPolicy(value);
  }

  override async readLatestTrove(value: NormalizedBranch, troveId: number) {
    priorities.push(["readLatestTrove", scopedRpcPriority()]);
    return super.readLatestTrove(value, troveId);
  }
}

class PriorityRecordingExecutor extends FakeExecutor {
  override async verifyBranch(value: NormalizedBranch): Promise<void> {
    priorities.push(["verifyBranch", scopedRpcPriority()]);
    return super.verifyBranch(value);
  }

  override async prepare(value: NormalizedBranch, troveIds: number[]) {
    priorities.push(["prepare", scopedRpcPriority()]);
    return super.prepare(value, troveIds);
  }

  override async sign(prepared: PreparedLiquidation) {
    priorities.push(["sign", scopedRpcPriority()]);
    return super.sign(prepared);
  }

  override async submit(signedEnvelopeXdr: string) {
    priorities.push(["submit", scopedRpcPriority()]);
    return super.submit(signedEnvelopeXdr);
  }

  override async resolveOnce() {
    priorities.push(["resolveOnce", scopedRpcPriority()]);
    return super.resolveOnce();
  }
}

describe("liquidation worker", () => {
  it("queues the fresh re-reads, the preparation and the submission at execution priority", async () => {
    priorities.length = 0;
    const context = setup();
    const worker = new LiquidationWorker(
      context.config,
      new PriorityRecordingReader(),
      new PriorityRecordingExecutor(),
      context.reconciler,
      context.store,
      context.metrics,
      context.app.log,
    );
    await worker.start();
    expect(priorities.map(([call]) => call)).toEqual([
      "readBranchPolicy",
      "verifyBranch",
      "readLatestTrove",
      "prepare",
      "sign",
      "submit",
      "resolveOnce",
    ]);
    expect(priorities.filter(([, scope]) => scope !== "execution")).toEqual([]);
    await worker.stop();
    await context.app.close();
    context.store.close();
  });

  it("persists every boundary and submits a newly signed envelope exactly once", async () => {
    const context = setup();
    const executor = new FakeExecutor();
    const worker = new LiquidationWorker(
      context.config,
      context.reader,
      executor,
      context.reconciler,
      context.store,
      context.metrics,
      context.app.log,
    );
    await worker.start();
    expect(executor.submissions).toBe(1);
    expect(context.store.listActiveLiquidationAttempts()).toEqual([]);
    expect(worker.status()).toMatchObject({ ready: true, unresolvedAttempts: 0 });
    const metricText = await context.metrics.registry.metrics();
    expect(metricText).toContain('lucent_transaction_fee_stroops{component="inclusion"} 120');
    expect(metricText).toContain("lucent_liquidation_confirmation_seconds_count 1");
    await worker.stop();
    await context.app.close();
    context.store.close();
  });

  it("records and terminates a fee-cap rejection without signing or submitting", async () => {
    const context = setup();
    const executor = new FeeRejectingExecutor();
    const worker = new LiquidationWorker(
      context.config,
      context.reader,
      executor,
      context.reconciler,
      context.store,
      context.metrics,
      context.app.log,
    );
    await worker.start();
    expect(executor.submissions).toBe(0);
    expect(context.store.listActiveLiquidationAttempts()).toEqual([]);
    expect(await context.metrics.registry.metrics()).toContain("lucent_fee_cap_rejections_total 1");
    await worker.stop();
    await context.app.close();
    context.store.close();
  });

  it("durably suppresses CannotRedistribute until relevant protocol state changes", async () => {
    const context = setup();
    const executor = new ProtocolRejectingExecutor();
    const createWorker = () =>
      new LiquidationWorker(
        context.config,
        context.reader,
        executor,
        context.reconciler,
        context.store,
        context.metrics,
        context.app.log,
      );

    const first = createWorker();
    await first.start();
    expect(executor.preparations).toBe(1);
    expect(context.store.getLiquidationSuppression(branch.id)?.reason).toBe("cannot_redistribute");
    await first.stop();

    const restarted = createWorker();
    await restarted.start();
    expect(executor.preparations).toBe(1);
    await restarted.stop();

    context.reader.policyValue = { ...policy, stabilityPoolDeposits: 1n };
    const changed = createWorker();
    await changed.start();
    expect(executor.preparations).toBe(2);
    await changed.stop();
    await context.app.close();
    context.store.close();
  });

  it("durably blocks execution when simulation requires state restoration", async () => {
    const context = setup();
    const executor = new RestorationRejectingExecutor();
    const createWorker = () =>
      new LiquidationWorker(
        context.config,
        context.reader,
        executor,
        context.reconciler,
        context.store,
        context.metrics,
        context.app.log,
      );

    const first = createWorker();
    await first.start();
    expect(executor.preparations).toBe(1);
    expect(context.store.getBranchState(branch.id)?.executionBlockedReason).toContain(
      "state_restoration_required",
    );
    expect(first.status()).toMatchObject({ ready: false });
    await first.stop();

    const restarted = createWorker();
    await restarted.start();
    expect(executor.preparations).toBe(1);
    expect(restarted.status()).toMatchObject({ ready: false });
    await restarted.stop();
    await context.app.close();
    context.store.close();
  });

  it("persists live compatibility failures and reports execution not ready", async () => {
    const context = setup();
    const executor = new IncompatibleExecutor();
    const worker = new LiquidationWorker(
      context.config,
      context.reader,
      executor,
      context.reconciler,
      context.store,
      context.metrics,
      context.app.log,
    );

    await worker.start();

    expect(executor.submissions).toBe(0);
    expect(context.store.getBranchState(branch.id)).toMatchObject({
      ready: false,
      compatibility: "incompatible",
      compatibilityBlocked: true,
    });
    expect(worker.status()).toMatchObject({
      ready: false,
      reason: expect.stringContaining("execution compatibility check failed"),
    });
    await worker.stop();
    await context.app.close();
    context.store.close();
  });

  it("recovers a persisted Signed envelope with one send", async () => {
    const context = setup();
    const network = createHash("sha256")
      .update(context.config.deployment.networkPassphrase)
      .digest("hex");
    let attempt = context.store.createLiquidationAttempt({
      id: "recover-signed",
      networkFingerprint: network,
      branchId: branch.id,
      sourceAccount,
      troveIds: [1],
    });
    attempt = context.store.transitionLiquidationAttempt(attempt.id, "Simulating");
    attempt = context.store.transitionLiquidationAttempt(attempt.id, "Simulated", {
      sourceSequence: 10n,
      maxTime: 2_000_000_000n,
    });
    context.store.transitionLiquidationAttempt(attempt.id, "Signed", {
      signedEnvelopeXdr: "persisted-signed-xdr",
      transactionHash: "a".repeat(64),
    });
    const executor = new FakeExecutor();
    const worker = new LiquidationWorker(
      context.config,
      context.reader,
      executor,
      context.reconciler,
      context.store,
      context.metrics,
      context.app.log,
    );
    await worker.start();
    expect(executor.submissions).toBe(1);
    expect(context.store.getLiquidationAttempt("recover-signed")?.state).toBe("Confirmed");
    await worker.stop();
    await context.app.close();
    context.store.close();
  });

  it("never resubmits an attempt whose SendStarted marker is durable", async () => {
    const context = setup();
    const network = createHash("sha256")
      .update(context.config.deployment.networkPassphrase)
      .digest("hex");
    let attempt = context.store.createLiquidationAttempt({
      id: "recover-send-started",
      networkFingerprint: network,
      branchId: branch.id,
      sourceAccount,
      troveIds: [1],
    });
    attempt = context.store.transitionLiquidationAttempt(attempt.id, "Simulating");
    attempt = context.store.transitionLiquidationAttempt(attempt.id, "Simulated", {
      sourceSequence: 10n,
      maxTime: 2_000_000_000n,
    });
    attempt = context.store.transitionLiquidationAttempt(attempt.id, "Signed", {
      signedEnvelopeXdr: "persisted-signed-xdr",
      transactionHash: "a".repeat(64),
    });
    context.store.transitionLiquidationAttempt(attempt.id, "SendStarted", {
      sendStartedAt: new Date().toISOString(),
    });
    const executor = new FakeExecutor();
    const worker = new LiquidationWorker(
      context.config,
      context.reader,
      executor,
      context.reconciler,
      context.store,
      context.metrics,
      context.app.log,
    );
    await worker.start();
    expect(executor.submissions).toBe(0);
    expect(context.store.getLiquidationAttempt("recover-send-started")?.state).toBe("Confirmed");
    await worker.stop();
    await context.app.close();
    context.store.close();
  });

  it("resolves a submit transport ambiguity after restart without resubmitting", async () => {
    const context = setup();
    const executor = new AmbiguousSubmitExecutor();
    const createWorker = () =>
      new LiquidationWorker(
        context.config,
        context.reader,
        executor,
        context.reconciler,
        context.store,
        context.metrics,
        context.app.log,
      );

    const first = createWorker();
    await first.start();
    const [ambiguous] = context.store.listActiveLiquidationAttempts();
    expect(executor.submissions).toBe(1);
    expect(ambiguous?.state).toBe("Ambiguous");
    if (!ambiguous) throw new Error("expected a durable ambiguous liquidation attempt");
    await first.stop();

    const restarted = createWorker();
    await restarted.start();
    expect(executor.submissions).toBe(1);
    expect(context.store.getLiquidationAttempt(ambiguous.id)?.state).toBe("Confirmed");
    await restarted.stop();
    await context.app.close();
    context.store.close();
  });

  it("resolves persisted attempts in monitor-only mode without submitting", async () => {
    const context = setup();
    const network = createHash("sha256")
      .update(context.config.deployment.networkPassphrase)
      .digest("hex");
    let attempt = context.store.createLiquidationAttempt({
      id: "monitor-recovery",
      networkFingerprint: network,
      branchId: branch.id,
      sourceAccount,
      troveIds: [1],
    });
    attempt = context.store.transitionLiquidationAttempt(attempt.id, "Simulating");
    attempt = context.store.transitionLiquidationAttempt(attempt.id, "Simulated", {
      sourceSequence: 10n,
      maxTime: 1n,
    });
    context.store.transitionLiquidationAttempt(attempt.id, "Signed", {
      signedEnvelopeXdr: "persisted-signed-xdr",
      transactionHash: "a".repeat(64),
    });
    const executor = new FakeExecutor(null);
    executor.resolutions = [{ status: "expired-unobserved" }];
    const recovery = new AttemptRecoveryWorker(
      context.config.deployment,
      executor,
      context.reconciler,
      context.store,
      context.metrics,
      context.app.log,
      30,
      60_000,
    );
    await recovery.start();
    expect(executor.submissions).toBe(0);
    expect(context.store.getLiquidationAttempt("monitor-recovery")?.state).toBe(
      "ExpiredUnobserved",
    );
    expect(recovery.status()).toMatchObject({ enabled: false, ready: true });
    await recovery.stop();
    await context.app.close();
    context.store.close();
  });
  it("recovers other signers after one resolution fails and finalizes ambiguous attempts consistently", async () => {
    const context = setup();
    const network = createHash("sha256")
      .update(context.config.deployment.networkPassphrase)
      .digest("hex");
    for (const [id, signer] of [
      ["first-recovery", sourceAccount],
      ["second-recovery", Keypair.random().publicKey()],
    ]) {
      if (!id || !signer) throw new Error("fixture");
      context.store.createLiquidationAttempt({
        id,
        networkFingerprint: network,
        branchId: branch.id,
        sourceAccount: signer,
        troveIds: [1],
      });
      context.store.transitionLiquidationAttempt(id, "Simulating");
      context.store.transitionLiquidationAttempt(id, "Simulated");
      context.store.transitionLiquidationAttempt(id, "Signed");
      context.store.transitionLiquidationAttempt(id, "SendStarted", {
        sendStartedAt: new Date().toISOString(),
      });
      context.store.transitionLiquidationAttempt(id, "Ambiguous", {
        errorClassification: "ambiguous",
        errorMessage: "timeout",
      });
    }
    const executor = new FakeExecutor(null);
    const resolve = vi
      .spyOn(executor, "resolveOnce")
      .mockRejectedValueOnce(new Error("RPC offline"))
      .mockResolvedValueOnce({ status: "confirmed", ledger: 124n, totals: null });
    const sent: Array<{ eventClass: string }> = [];
    const alerts = new AlertManager(
      {
        send: async (alert) => {
          sent.push(alert);
        },
      },
      context.app.log,
      1_000,
    );
    const info = vi.spyOn(context.app.log, "info");
    const recovery = new AttemptRecoveryWorker(
      context.config.deployment,
      executor,
      context.reconciler,
      context.store,
      context.metrics,
      context.app.log,
      30,
      60_000,
      alerts,
    );
    await recovery.start();
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(context.store.getLiquidationAttempt("first-recovery")?.state).toBe("Ambiguous");
    expect(context.store.getLiquidationAttempt("second-recovery")).toMatchObject({
      state: "Confirmed",
      errorClassification: null,
      errorMessage: null,
    });
    expect(sent).toEqual(
      expect.arrayContaining([expect.objectContaining({ eventClass: "liquidation_terminal" })]),
    );
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId: "second-recovery", result: "confirmed" }),
      "liquidation attempt reached a terminal state",
    );
    expect(recovery.status()).toMatchObject({
      ready: false,
      unresolvedAttempts: 1,
      reason: "RPC offline",
    });
    await recovery.stop();
    await context.app.close();
    context.store.close();
  });
});
