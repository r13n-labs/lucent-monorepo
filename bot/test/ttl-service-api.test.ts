import { resolve } from "node:path";

import { Contract, Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { RpcPool } from "../src/shared/stellar/rpc-pool.js";
import { loadTtlConfig } from "../src/ttl/config/schema.js";
import { createTtlRenewalBatch } from "../src/ttl/domain/renewal-plan.js";
import type { TtlAuditSnapshot } from "../src/ttl/domain/ttl-target.js";
import { buildTtlApi } from "../src/ttl/observability/api.js";
import { TtlMetrics } from "../src/ttl/observability/metrics.js";
import type { TtlSnapshotStore } from "../src/ttl/ports/ttl-snapshot-store.js";
import { TtlAuditService } from "../src/ttl/services/audit-service.js";
import { ttlNetworkFingerprint } from "../src/ttl/services/renewal-execution-service.js";
import { TtlSqliteStore } from "../src/ttl/storage/sqlite-store.js";

const config = loadTtlConfig({
  LUCENT_ENV: "testnet",
  LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
  LUCENT_RPC_URLS: "https://rpc.example.test",
  LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  TTL_LOG_LEVEL: "silent",
});

const snapshot: TtlAuditSnapshot = {
  observedAt: new Date().toISOString(),
  latestLedger: 123n,
  staticInventoryComplete: true,
  persistentCoverage: "not-implemented",
  productionReady: false,
  blockers: [],
  targets: [],
};

describe("TTL audit service API", () => {
  it("exposes honest read-only status, readiness, plan, and metrics", async () => {
    const saved: TtlAuditSnapshot[] = [];
    const store: TtlSnapshotStore = {
      initialize: () => undefined,
      saveSnapshot: (value) => saved.push(value),
      listTargets: () => [],
      close: () => undefined,
    };
    const metrics = new TtlMetrics("testnet");
    const service = new TtlAuditService({ audit: async () => snapshot }, store, 60_000, metrics, {
      info: () => undefined,
      warn: () => undefined,
    });
    const rpcPool = new RpcPool(["https://rpc.example.test"]);
    const app = buildTtlApi({ config, service, metrics, rpcPool });
    await service.start();

    const ready = await app.inject({ method: "GET", url: "/health/ready" });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({
      status: "not-ready",
      mode: "persistent-audit",
      productionReady: false,
      reasons: ["persistent TTL inventory is incomplete"],
    });
    const status = await app.inject({ method: "GET", url: "/v1/ttl/status" });
    expect(status.json()).toMatchObject({
      executionEnabled: false,
      persistentCoverage: "not-implemented",
      latestLedger: "123",
    });
    const plan = await app.inject({ method: "GET", url: "/v1/ttl/plan" });
    expect(plan.json()).toMatchObject({ executionAvailable: true, candidateCount: 0 });
    const metricResponse = await app.inject({ method: "GET", url: "/metrics" });
    expect(metricResponse.body).toContain("lucent_ttl_audits_total");
    expect(saved).toEqual([snapshot]);

    await service.stop();
    await app.close();
  });

  it("redacts durable renewal material from attempt history", async () => {
    const signer = Keypair.random();
    const executionConfig = loadTtlConfig({
      LUCENT_ENV: "testnet",
      LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
      LUCENT_RPC_URLS: "https://rpc.example.test",
      LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
      TTL_SIGNER_PUBLIC_KEY: signer.publicKey(),
      TTL_LOG_LEVEL: "silent",
    });
    const sqlite = new TtlSqliteStore(":memory:");
    sqlite.initialize(executionConfig.deployment);
    const ledgerKey = new Contract(executionConfig.deployment.starUsd.sac).getFootprint();
    const target = {
      id: `instance:${executionConfig.deployment.starUsd.sac}`,
      kind: "asset_instance" as const,
      ledgerKeyXdr: ledgerKey.toXDR("base64"),
      contractId: executionConfig.deployment.starUsd.sac,
      wasmHash: null,
      roles: ["starUsdSac"],
      branchIds: [],
      expectedWasmHash: null,
      actualWasmHash: null,
      latestLedger: 100n,
      liveUntilLedger: 200n,
      remainingLedgers: 100n,
      state: "renewal" as const,
    };
    const attempt = sqlite.createAttempt({
      id: "redacted-attempt",
      networkFingerprint: ttlNetworkFingerprint(executionConfig),
      sourceAccount: signer.publicKey(),
      batch: createTtlRenewalBatch(1_000, [target]),
      preflight: { private: "preflight-sentinel" },
    });
    sqlite.transitionAttempt(attempt.id, "Simulating");
    sqlite.transitionAttempt(attempt.id, "Simulated", {
      simulationResultJson: "simulation-sentinel",
      simulationLedger: 101n,
      sourceSequence: 1n,
      minTime: 0n,
      maxTime: 2_000_000_000n,
      inclusionFee: 100n,
      resourceFee: 900n,
      totalFee: 1_000n,
    });
    sqlite.transitionAttempt(attempt.id, "Signed", {
      signedEnvelopeXdr: "envelope-sentinel",
      transactionHash: "ab".repeat(32),
    });
    const metrics = new TtlMetrics("testnet");
    const service = new TtlAuditService({ audit: async () => snapshot }, sqlite, 60_000, metrics, {
      info: () => undefined,
      warn: () => undefined,
    });
    const app = buildTtlApi({
      config: executionConfig,
      service,
      metrics,
      rpcPool: new RpcPool(["https://rpc.example.test"]),
      store: sqlite,
    });

    const response = await app.inject({ method: "GET", url: "/v1/ttl/attempts" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject([
      {
        id: "redacted-attempt",
        ledgerKeyCount: 1,
        preflightPersisted: true,
        simulationResultPersisted: true,
        signedEnvelopePersisted: true,
      },
    ]);
    expect(response.body).not.toContain(target.ledgerKeyXdr);
    expect(response.body).not.toContain("preflight-sentinel");
    expect(response.body).not.toContain("simulation-sentinel");
    expect(response.body).not.toContain("envelope-sentinel");
    expect(response.body).not.toContain("ab".repeat(32));

    await app.close();
    sqlite.close();
  });

  it("authenticates persistent automation controls", async () => {
    const keeper = Keypair.random();
    const operatorToken = "operator-token-that-is-at-least-32-characters";
    const automationConfig = loadTtlConfig({
      LUCENT_ENV: "testnet",
      LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
      LUCENT_RPC_URLS: "https://rpc.example.test",
      LUCENT_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
      TTL_EXECUTION_ENABLED: "true",
      TTL_SUBMIT_ENABLED: "true",
      TTL_ALLOW_TESTNET_EXECUTION: "true",
      TTL_AUTOMATION_ENABLED: "true",
      TTL_KEEPER_SECRET: keeper.secret(),
      TTL_OPERATOR_TOKEN: operatorToken,
      TTL_LOG_LEVEL: "silent",
    });
    const metrics = new TtlMetrics("testnet");
    const store = new TtlSqliteStore(":memory:");
    store.initialize(automationConfig.deployment);
    const service = new TtlAuditService({ audit: async () => snapshot }, store, 60_000, metrics, {
      info: () => undefined,
      warn: () => undefined,
    });
    let paused = true;
    let pauseCalls = 0;
    const control = () => ({
      paused,
      policyFingerprint: "ab".repeat(32),
      lastAction: paused ? "operator-pause" : "operator-resume",
      updatedAt: new Date().toISOString(),
    });
    const automation = {
      status: () => ({ paused, policyReady: !paused, policyBlockers: paused ? ["paused"] : [] }),
      listHistory: () => [],
      pause: () => {
        paused = true;
        pauseCalls += 1;
        return control();
      },
      resume: () => {
        paused = false;
        return control();
      },
    };
    const app = buildTtlApi({
      config: automationConfig,
      service,
      metrics,
      rpcPool: new RpcPool(["https://rpc.example.test"]),
      submitRpcPool: new RpcPool(["https://submit.example.test"]),
      signer: { assertReady: async () => undefined },
      signerBalance: async () => 1n,
      minimumSignerBalanceStroops: 2n,
      automation,
      store,
    });

    expect((await app.inject({ method: "GET", url: "/health/ready" })).json().reasons).toContain(
      "TTL signer balance is below its configured floor and fee reserve",
    );

    expect((await app.inject({ method: "POST", url: "/v1/ttl/control/pause" })).statusCode).toBe(
      401,
    );
    expect(pauseCalls).toBe(0);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/v1/ttl/control/pause",
          headers: { authorization: `Bearer ${operatorToken}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(pauseCalls).toBe(1);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/v1/ttl/control/resume",
          headers: { authorization: `Bearer ${operatorToken}` },
        })
      ).json(),
    ).toMatchObject({ control: { paused: false } });

    await app.close();
    store.close();
  });
});
