import { resolve } from "node:path";

import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import type { RedemptionAttempt } from "../src/redemption/domain/attempt.js";
import { RATE_SCALE, routeRedemption } from "../src/redemption/domain/routing.js";
import { buildRedemptionApi } from "../src/redemption/observability/api.js";
import { RedemptionMetrics } from "../src/redemption/observability/metrics.js";
import type { Ed25519Signer } from "../src/redemption/ports/ed25519-signer.js";
import type {
  RedemptionReader,
  RedemptionSnapshot,
} from "../src/redemption/ports/redemption-reader.js";
import type { RedemptionAutomationWorker } from "../src/redemption/services/automation-worker.js";
import { RedemptionMonitor } from "../src/redemption/services/monitor.js";
import { RpcPool } from "../src/shared/stellar/rpc-pool.js";
import type { RpcEndpointStatus } from "../src/shared/stellar/rpc-pool.js";

const viewer = "GAOOEZW2KCYC34NQAXCPCYIHW2BKKVBODVOXGNGYEHLJ4OIU5O7HYBGM";

function snapshot(amount: bigint, redemptionRate = RATE_SCALE / 100n): RedemptionSnapshot {
  const input = {
    id: "xlm",
    token: "XLM",
    active: true,
    redeemable: true,
    totalDebt: 1_000_000_000n,
    unbackedDebt: 1_000_000_000n,
    price: RATE_SCALE / 5n,
    feeFloor: RATE_SCALE / 200n,
    target: {
      troveId: 1,
      status: "Active" as const,
      entireCollateral: 10_000_000_000n,
      entireDebt: 1_000_000_000n,
      annualInterestRate: RATE_SCALE / 20n,
      collateralRatio: 2n * RATE_SCALE,
      eligible: true,
    },
  };
  const routing = routeRedemption(amount, [input]);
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
    tokens: ["XLM"],
    topologyMatchesDeployment: true,
    baseRate: 0n,
    decayedBaseRate: 0n,
    iterationLimit: 1,
    routing,
    branches: [
      {
        ...input,
        branchManager: "manager",
        registeredBranchMatchesDeployment: true,
        redemptionRate,
        allocation: amount,
      },
    ],
    projection: {
      redeemedDebt: amount,
      collateralSent: amount * 5n,
      collateralFee: 0n,
      branchesUsed: 1,
      iterations: 1,
      targetBranchId: "xlm",
      targetTroveId: 1,
    },
    blockedReasons: [],
  };
}

class FakeRedemptionReader implements RedemptionReader {
  calls: bigint[] = [];

  constructor(private readonly redemptionRate = RATE_SCALE / 100n) {}

  async readSnapshot(amount: bigint): Promise<RedemptionSnapshot> {
    this.calls.push(amount);
    return snapshot(amount, this.redemptionRate);
  }
}

class ControllableRpcPool extends RpcPool {
  healthy = false;

  override statuses(): RpcEndpointStatus[] {
    return [
      {
        url: "https://submit.example.test/rpc",
        healthy: this.healthy,
        failures: this.healthy ? 0 : 2,
        lastError: this.healthy ? null : "submit RPC unavailable",
        lastSuccessAt: this.healthy ? new Date().toISOString() : null,
        lastFailureAt: this.healthy ? null : new Date().toISOString(),
        cooldownUntil: null,
      },
    ];
  }
}

describe("redemption HTTP API", () => {
  it("separates liveness/readiness and serves cached and on-demand quotes", async () => {
    const config = loadRedemptionConfig({
      LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/local-deployment.json"),
      REDEMPTION_VIEWER_PUBLIC_KEY: viewer,
      REDEMPTION_LOG_LEVEL: "silent",
      REDEMPTION_POLL_INTERVAL_MS: "1000",
      REDEMPTION_MAX_SNAPSHOT_AGE_MS: "2000",
    });
    const reader = new FakeRedemptionReader();
    const metrics = new RedemptionMetrics("local", config.runtime.maximumFee);
    const rpcPool = new RpcPool(config.deployment.rpcUrls);
    const monitor = new RedemptionMonitor(reader, config.runtime.amount, 60_000, metrics, {
      info: () => undefined,
      warn: () => undefined,
    });
    const app = buildRedemptionApi({ config, monitor, reader, metrics, rpcPool });

    expect((await app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(503);
    await monitor.start();
    expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/v1/redemption/quote" })).json()).toMatchObject(
      {
        ledger: "123",
        routing: { requestedDebt: "10000000" },
      },
    );
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/v1/redemption/quote?amount_base_units=20000000",
        })
      ).json(),
    ).toMatchObject({ routing: { requestedDebt: "20000000" } });
    expect(reader.calls).toEqual([10_000_000n, 20_000_000n]);
    expect((await app.inject({ method: "GET", url: "/metrics" })).body).toContain(
      "lucent_redemption_bot_info",
    );

    await monitor.stop();
    await app.close();
  });

  it("fails readiness, status, and metrics when the quote exceeds the fee cap", async () => {
    const config = loadRedemptionConfig({
      LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/local-deployment.json"),
      REDEMPTION_VIEWER_PUBLIC_KEY: viewer,
      REDEMPTION_LOG_LEVEL: "silent",
      REDEMPTION_MAX_FEE_BPS: "50",
    });
    const reader = new FakeRedemptionReader(RATE_SCALE / 100n);
    const metrics = new RedemptionMetrics("local", config.runtime.maximumFee);
    const rpcPool = new RpcPool(config.deployment.rpcUrls);
    const monitor = new RedemptionMonitor(reader, config.runtime.amount, 60_000, metrics, {
      info: () => undefined,
      warn: () => undefined,
    });
    const app = buildRedemptionApi({ config, monitor, reader, metrics, rpcPool });

    await monitor.start();
    const ready = await app.inject({ method: "GET", url: "/health/ready" });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({
      reasons: ["quoted redemption fee exceeds the configured maximum"],
    });
    expect(
      (await app.inject({ method: "GET", url: "/v1/redemption/status" })).json(),
    ).toMatchObject({ blockers: ["quoted redemption fee exceeds the configured maximum"] });
    expect((await app.inject({ method: "GET", url: "/v1/redemption/quote" })).json()).toMatchObject(
      {
        executionBlockers: ["quoted redemption fee exceeds the configured maximum"],
      },
    );
    const metricBody = (await app.inject({ method: "GET", url: "/metrics" })).body;
    expect(metricBody).toContain("lucent_redemption_ready 0");
    expect(metricBody).toContain("lucent_redemption_blockers 1");

    await monitor.stop();
    await app.close();
  });

  it("fails execution readiness when the configured signer becomes unavailable", async () => {
    const keypair = Keypair.random();
    const config = loadRedemptionConfig({
      LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/local-deployment.json"),
      REDEMPTION_REDEEMER_SECRET: keypair.secret(),
      REDEMPTION_EXECUTION_ENABLED: "true",
      REDEMPTION_LOG_LEVEL: "silent",
    });
    const reader = new FakeRedemptionReader();
    const metrics = new RedemptionMetrics("local", config.runtime.maximumFee);
    const rpcPool = new RpcPool(config.deployment.rpcUrls);
    const monitor = new RedemptionMonitor(reader, config.runtime.amount, 60_000, metrics, {
      info: () => undefined,
      warn: () => undefined,
    });
    const signer: Ed25519Signer = {
      publicKey: keypair.publicKey(),
      async assertReady() {
        throw new Error("signer unavailable");
      },
      async signDigest() {
        throw new Error("must not sign during readiness");
      },
    };
    const app = buildRedemptionApi({ config, monitor, reader, metrics, rpcPool, signer });

    await monitor.start();
    const ready = await app.inject({ method: "GET", url: "/health/ready" });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({ reasons: ["redemption signer is not ready"] });

    await monitor.stop();
    await app.close();
  });

  it("fails execution readiness when the pinned submit RPC is unavailable", async () => {
    const keypair = Keypair.random();
    const config = loadRedemptionConfig({
      LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/local-deployment.json"),
      REDEMPTION_REDEEMER_SECRET: keypair.secret(),
      REDEMPTION_EXECUTION_ENABLED: "true",
      REDEMPTION_LOG_LEVEL: "silent",
    });
    const reader = new FakeRedemptionReader();
    const metrics = new RedemptionMetrics("local", config.runtime.maximumFee);
    const rpcPool = new RpcPool(config.deployment.rpcUrls);
    const submitRpcPool = new ControllableRpcPool([config.deployment.submitRpcUrl]);
    const monitor = new RedemptionMonitor(reader, config.runtime.amount, 60_000, metrics, {
      info: () => undefined,
      warn: () => undefined,
    });
    const signer: Ed25519Signer = {
      publicKey: keypair.publicKey(),
      async assertReady() {},
      async signDigest() {
        throw new Error("must not sign during readiness");
      },
    };
    const app = buildRedemptionApi({
      config,
      monitor,
      reader,
      metrics,
      rpcPool,
      submitRpcPool,
      signer,
    });

    await monitor.start();
    const unavailable = await app.inject({ method: "GET", url: "/health/ready" });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toMatchObject({
      reasons: ["redemption submit RPC is not ready"],
    });
    submitRpcPool.healthy = true;
    expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(200);

    await monitor.stop();
    await app.close();
  });

  it("authenticates controls and strips execution payloads from attempt history", async () => {
    const operatorToken = "operator-token-that-is-at-least-32-characters";
    const config = loadRedemptionConfig({
      LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/local-deployment.json"),
      REDEMPTION_REDEEMER_SECRET: Keypair.random().secret(),
      REDEMPTION_EXECUTION_ENABLED: "true",
      REDEMPTION_SUBMIT_ENABLED: "true",
      REDEMPTION_AUTOMATION_ENABLED: "true",
      REDEMPTION_OPERATOR_TOKEN: operatorToken,
      REDEMPTION_LOG_LEVEL: "silent",
    });
    const reader = new FakeRedemptionReader();
    const metrics = new RedemptionMetrics("local", config.runtime.maximumFee);
    const rpcPool = new RpcPool(config.deployment.rpcUrls);
    const monitor = new RedemptionMonitor(reader, config.runtime.amount, 60_000, metrics, {
      info: () => undefined,
      warn: () => undefined,
    });
    let pauseCalls = 0;
    const unsafeAttempt = {
      id: "attempt-1",
      networkFingerprint: "network",
      sourceAccount: viewer,
      amount: 10_000_000n,
      maximumFee: RATE_SCALE / 20n,
      state: "Confirmed",
      preflightJson: "private-preflight",
      simulationLedger: 123n,
      simulationResultJson: "private-simulation",
      signedEnvelopeXdr: "private-envelope",
      transactionHash: "public-hash",
      sourceSequence: 1n,
      maxTime: 2n,
      totalFee: 100n,
      actualFeeStroops: 90n,
      sendStartedAt: null,
      submissionStatus: "PENDING",
      submissionResponseJson: "private-submission",
      result: null,
      confirmedLedger: 124n,
      errorClassification: null,
      errorMessage: null,
      createdAt: "2026-09-07T00:00:00.000Z",
      updatedAt: "2026-09-07T00:00:00.000Z",
      completedAt: "2026-09-07T00:00:00.000Z",
    } satisfies RedemptionAttempt;
    const automation = {
      status: () => ({ enabled: true, paused: true }),
      listAttempts: () => [unsafeAttempt],
      listHistory: () => [unsafeAttempt],
      pause: () => {
        pauseCalls += 1;
        return {
          paused: true,
          approvalPending: false,
          approvalExpiresAt: null,
          updatedAt: "2026-09-07T00:00:00.000Z",
        };
      },
      resume: () => ({
        paused: false,
        approvalPending: false,
        approvalExpiresAt: null,
        updatedAt: "2026-09-07T00:00:00.000Z",
      }),
      approveOnce: () => ({
        paused: false,
        approvalPending: true,
        approvalExpiresAt: "2026-09-07T00:05:00.000Z",
        updatedAt: "2026-09-07T00:00:00.000Z",
      }),
    } as unknown as RedemptionAutomationWorker;
    const app = buildRedemptionApi({
      config,
      monitor,
      reader,
      metrics,
      rpcPool,
      automation,
    });

    expect(
      (await app.inject({ method: "POST", url: "/v1/redemption/control/pause" })).statusCode,
    ).toBe(401);
    expect(pauseCalls).toBe(0);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/v1/redemption/control/pause",
          headers: { authorization: `Bearer ${operatorToken}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(pauseCalls).toBe(1);

    const attempts = await app.inject({ method: "GET", url: "/v1/redemption/attempts" });
    expect(attempts.statusCode).toBe(200);
    expect(attempts.body).not.toContain("private-preflight");
    expect(attempts.body).not.toContain("private-simulation");
    expect(attempts.body).not.toContain("private-envelope");
    expect(attempts.body).not.toContain("private-submission");
    expect(attempts.json()).toMatchObject([
      {
        id: "attempt-1",
        transactionHash: "public-hash",
        preflightPersisted: true,
        signedEnvelopePersisted: true,
      },
    ]);
    await app.close();
  });
});
