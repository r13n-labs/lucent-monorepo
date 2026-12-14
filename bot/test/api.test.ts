import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { AppConfig, NormalizedBranch } from "../src/liquidation/config/types.js";
import { buildApi } from "../src/liquidation/observability/api.js";
import { BotMetrics } from "../src/liquidation/observability/metrics.js";
import type {
  BranchPolicy,
  LucentReader,
  SortedTroveIds,
} from "../src/liquidation/ports/lucent-reader.js";
import { LedgerProgress } from "../src/liquidation/services/ledger-progress.js";
import { SqliteStore } from "../src/liquidation/storage/sqlite-store.js";
import { createTroveSnapshot } from "../src/shared/domain/precision.js";
import { RpcPool } from "../src/shared/stellar/rpc-pool.js";
import { branch, policy } from "./helpers.js";

const directories: string[] = [];

class FakeReader implements LucentReader {
  async readBranchPolicy(_branch: NormalizedBranch): Promise<BranchPolicy> {
    return policy;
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
      annualInterestRate: 1n,
      updatedAt: 1n,
    };
  }
}

class ControllableRpcPool extends RpcPool {
  healthy = true;

  override statuses() {
    return [
      {
        url: "http://localhost:8000/soroban/rpc",
        healthy: this.healthy,
        failures: this.healthy ? 0 : 1,
        lastError: this.healthy ? null : "RPC unavailable",
        lastSuccessAt: this.healthy ? new Date(0).toISOString() : null,
        lastFailureAt: this.healthy ? null : new Date(0).toISOString(),
        cooldownUntil: null,
      },
    ];
  }
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("HTTP API", () => {
  it("separates liveness from readiness and returns stringified contract integers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lucent-api-test-"));
    directories.push(directory);
    const store = new SqliteStore(join(directory, "state.sqlite"));
    store.registerBranch(branch, "fingerprint");
    const config: AppConfig = {
      runtime: {
        environment: "local",
        deploymentFile: "fixture.json",
        viewerPublicKey: "GAOOEZW2KCYC34NQAXCPCYIHW2BKKVBODVOXGNGYEHLJ4OIU5O7HYBGM",
        executionEnabled: false,
        allowTestnetExecution: false,
        liquidatorSecret: null,
        dataPath: join(directory, "state.sqlite"),
        pollIntervalMs: 5_000,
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
        transactionTimeoutSeconds: 120,
        authLedgerTtl: 100,
        minimumInclusionFeeStroops: 100n,
        inclusionFeePercentile: "p50",
        inclusionFeeMultiplierBps: 12_000n,
        inclusionFeeFlatStroops: 0n,
        maximumTransactionFeeStroops: 10_000_000n,
        minimumSignerBalanceStroops: 50_000_000n,
        signerLeaseSeconds: 30,
        resolutionRpcQuorum: 1,
        confirmationPollMs: 800,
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
    const rpcPool = new ControllableRpcPool(config.deployment.rpcUrls);
    let progressClock = 1_000_000;
    const ledgerProgress = new LedgerProgress(() => progressClock);
    const app = buildApi({
      config,
      store,
      reader: new FakeReader(),
      metrics,
      rpcPool,
      ledgerProgress,
      execution: {
        status: () => ({
          enabled: true,
          ready: true,
          leaseHeld: true,
          signerBalance: 123_456_789_012_345_678n,
          unresolvedAttempts: 0,
          reason: null,
        }),
      },
    });

    expect((await app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(503);

    const trove = createTroveSnapshot({
      branchId: branch.id,
      trove: await new FakeReader().readLatestTrove(branch, 1),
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
    store.commitEventPage({
      branchId: branch.id,
      checkpoint: { cursor: "checkpoint-123", ledger: policy.ledger },
      events: [],
      update: null,
    });

    expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(200);
    // Ledger progress that cannot be established within the bound is reported, with the reason.
    ledgerProgress.observe(branch.id, 123n);
    progressClock += 29_000;
    expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(200);
    progressClock += 2_000;
    expect((await app.inject({ method: "GET", url: "/health/ready" })).json()).toMatchObject({
      status: "not-ready",
      reasons: [
        expect.stringMatching(/^xlm ledger progress unknown: no new ledger observed for 31s$/),
      ],
    });
    ledgerProgress.observe(branch.id, 122n);
    expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(503);
    ledgerProgress.observe(branch.id, 124n);
    expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(200);
    rpcPool.healthy = false;
    expect((await app.inject({ method: "GET", url: "/health/ready" })).json()).toMatchObject({
      status: "not-ready",
      reasons: expect.arrayContaining(["no healthy read RPC endpoint"]),
    });
    rpcPool.healthy = true;
    const response = await app.inject({ method: "GET", url: "/v1/branches/xlm/troves/1" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: 1,
      entireCollateral: "90",
      entireDebt: "100",
    });
    expect((await app.inject({ method: "GET", url: "/metrics" })).body).toContain(
      "lucent_bot_info",
    );
    expect(
      (await app.inject({ method: "GET", url: "/v1/branches/xlm/troves" })).json(),
    ).toMatchObject({ branch: "xlm", troves: [expect.objectContaining({ id: 1 })] });
    expect((await app.inject({ method: "GET", url: "/v1/execution" })).json()).toMatchObject({
      enabled: true,
      ready: true,
      leaseHeld: true,
      signerBalanceXlm: "12345678901.2345678",
      unresolvedAttempts: 0,
    });

    await app.close();
    store.close();
  });
});
