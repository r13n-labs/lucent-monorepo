import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import type { AppConfig, NormalizedBranch } from "../src/liquidation/config/types.js";
import { BotMetrics } from "../src/liquidation/observability/metrics.js";
import type {
  LiquidationExecutor,
  PreparedLiquidation,
  SignedLiquidation,
  SubmissionResult,
  TransactionResolution,
} from "../src/liquidation/ports/liquidation-executor.js";
import type {
  BranchPolicy,
  LucentReader,
  SortedTroveIds,
} from "../src/liquidation/ports/lucent-reader.js";
import { LiquidationWorker } from "../src/liquidation/services/liquidation-worker.js";
import { Reconciler } from "../src/liquidation/services/reconciler.js";
import { SqliteStore } from "../src/liquidation/storage/sqlite-store.js";
import { branch, policy } from "./helpers.js";

/**
 * The hard rule of the lens: it feeds monitoring and candidate detection only. Every value that
 * decides to sign, or goes into a transaction, is read from the protocol contracts at prepare time.
 */

const sourceAccount = "GAOOEZW2KCYC34NQAXCPCYIHW2BKKVBODVOXGNGYEHLJ4OIU5O7HYBGM";
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** The chain, as the individual reads see it: a healthy trove at a healthy price. */
const TRUTH: BranchPolicy = { ...policy, effectivePrice: 500_000_000_000_000n };
/** What a lying or broken lens claims: a price at which the same trove is far below the minimum. */
const LIE: BranchPolicy = { ...policy, effectivePrice: 1_000_000_000n };

class LyingLensReader implements LucentReader {
  monitoringReads = 0;
  authoritativeReads = 0;
  troveReads = 0;

  async readBranchPolicy(): Promise<BranchPolicy> {
    this.authoritativeReads += 1;
    return TRUTH;
  }

  async readMonitoringPolicy(): Promise<BranchPolicy> {
    this.monitoringReads += 1;
    return LIE;
  }

  async readSortedTroveIds(): Promise<SortedTroveIds> {
    return { ids: [1], declaredSize: 1n };
  }

  async readLatestTrove(_branch: NormalizedBranch, troveId: number) {
    this.troveReads += 1;
    return {
      id: troveId,
      status: "Active" as const,
      entireCollateral: 1_000n,
      entireDebt: 100n,
      annualInterestRate: 0n,
      updatedAt: 1n,
    };
  }
}

class RecordingExecutor implements LiquidationExecutor {
  readonly sourceAccount = sourceAccount;
  prepared: number[][] = [];
  signed = 0;
  submissions = 0;

  async verifyBranch(): Promise<void> {}

  async getSignerBalance(): Promise<bigint> {
    return 1_000_000_000n;
  }

  async prepare(branchValue: NormalizedBranch, troveIds: number[]): Promise<PreparedLiquidation> {
    this.prepared.push(troveIds);
    return {
      branchId: branchValue.id,
      troveIds,
      simulationLedger: 123n,
      simulationResultJson: "{}",
      sourceSequence: 10n,
      minTime: 0n,
      maxTime: 2_000_000_000n,
      inclusionFee: 100n,
      resourceFee: 100n,
      totalFee: 200n,
      internal: {},
    };
  }

  async sign(): Promise<SignedLiquidation> {
    this.signed += 1;
    return { envelopeXdr: "signed", transactionHash: "a".repeat(64) };
  }

  async submit(): Promise<SubmissionResult> {
    this.submissions += 1;
    return { status: "PENDING", hash: "a".repeat(64), latestLedger: 1n, responseJson: "{}" };
  }

  async resolveOnce(): Promise<TransactionResolution> {
    return { status: "pending" };
  }
}

function workerFor(reader: LucentReader, executor: RecordingExecutor) {
  const directory = mkdtempSync(join(tmpdir(), "lens-sign-safety-"));
  directories.push(directory);
  const dataPath = join(directory, "state.sqlite");
  const store = new SqliteStore(dataPath);
  store.registerBranch(branch, "fingerprint");
  const reconciler = new Reconciler(reader, store, 2, 100, 11_000n);
  const app = Fastify({ logger: false });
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
  const worker = new LiquidationWorker(
    config,
    reader,
    executor,
    reconciler,
    store,
    new BotMetrics("local"),
    app.log,
  );
  return { store, reconciler, worker, app };
}

describe("a lens that is wrong cannot make the keeper sign", () => {
  it("turns a spurious candidate into nothing: the sign-time re-read rejects it", async () => {
    const reader = new LyingLensReader();
    const executor = new RecordingExecutor();
    const { store, reconciler, worker, app } = workerFor(reader, executor);

    // A full reconciliation reads individually, then the per-ledger refresh runs on the lens's lie.
    await reconciler.reconcile(branch);
    expect(store.listTroves(branch.id).some((trove) => trove.liquidatable)).toBe(false);
    await reconciler.refreshPolicy(branch);
    expect(reader.monitoringReads).toBe(1);
    const candidates = store.listTroves(branch.id).filter((trove) => trove.liquidatable);
    expect(candidates.map((trove) => trove.id)).toEqual([1]);

    // The worker acts on that candidate list and re-reads policy and trove from the contracts.
    const authoritativeBefore = reader.authoritativeReads;
    const trovesBefore = reader.troveReads;
    await worker.start();
    expect(reader.authoritativeReads).toBeGreaterThan(authoritativeBefore);
    expect(reader.troveReads).toBeGreaterThan(trovesBefore);
    expect(reader.monitoringReads).toBe(1);
    expect(executor.prepared).toEqual([]);
    expect(executor.signed).toBe(0);
    expect(executor.submissions).toBe(0);

    await worker.stop();
    await app.close();
    store.close();
  });

  it("signs from individually read values when the candidate is real", async () => {
    // The mirror image: the lens says all is well and the chain says the trove is underwater.
    class HidingLensReader extends LyingLensReader {
      override async readBranchPolicy(): Promise<BranchPolicy> {
        this.authoritativeReads += 1;
        return LIE;
      }
      override async readMonitoringPolicy(): Promise<BranchPolicy> {
        this.monitoringReads += 1;
        return TRUTH;
      }
    }
    const reader = new HidingLensReader();
    const executor = new RecordingExecutor();
    const { store, reconciler, worker, app } = workerFor(reader, executor);
    await reconciler.reconcile(branch);
    expect(store.listTroves(branch.id).filter((trove) => trove.liquidatable)).toHaveLength(1);

    await worker.start();
    // The full reconcile is individual, so the real candidate is found and acted on at once, and
    // the transaction is prepared from a policy and troves read individually at that moment.
    expect(executor.prepared).toEqual([[1]]);
    expect(reader.monitoringReads).toBe(0);
    await worker.stop();
    await app.close();
    store.close();
  });
});

describe("source boundaries of the lens", () => {
  const sourceRoot = resolve(import.meta.dirname, "../src");

  function sourceFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const absolute = resolve(directory, entry.name);
      if (entry.isDirectory()) return sourceFiles(absolute);
      return entry.name.endsWith(".ts") ? [absolute] : [];
    });
  }

  const files = sourceFiles(sourceRoot)
    .filter((file) => !file.includes(`${sep}generated${sep}`))
    .map((file) => ({
      path: relative(sourceRoot, file).split(sep).join("/"),
      source: readFileSync(file, "utf8"),
    }));

  it("lets only the policy refresh and the redemption monitor ask for a monitoring read", () => {
    const callers = files
      .filter((file) => /\.readMonitoring(Policy|Snapshot)\b/.test(file.source))
      .map((file) => file.path)
      .sort();
    expect(callers).toEqual([
      "liquidation/services/reconciler.ts",
      "redemption/services/monitor.ts",
    ]);
  });

  it("keeps the lens modules out of everything that signs", () => {
    const signing = files.filter((file) =>
      /(^|\/)(liquidation-executor|redemption-executor|atomic-executor|aquarius-swap-executor|liquidation-worker|execution-service|cycle-planner|cycle-service|automation-worker|atomic-worker|swap-execution-service)\.ts$/.test(
        file.path,
      ),
    );
    expect(signing.length).toBeGreaterThanOrEqual(8);
    for (const file of signing) {
      expect(file.source, file.path).not.toMatch(/lens|readMonitoring/i);
    }
  });

  it("confines the lens client to the two readers, their config and the metrics", () => {
    const importers = files
      .filter((file) => /stellar\/lens\//.test(file.source))
      .map((file) => file.path)
      .filter((path) => !path.startsWith("shared/stellar/lens/"))
      .sort();
    expect(importers).toEqual([
      "liquidation/config/schema.ts",
      "liquidation/config/types.ts",
      "liquidation/stellar/lens-policy.ts",
      "liquidation/stellar/lucent-reader.ts",
      "redemption/config/schema.ts",
      "redemption/stellar/lens-snapshot.ts",
      "redemption/stellar/redemption-reader.ts",
      "shared/observability/lens-metrics.ts",
    ]);
  });
});
