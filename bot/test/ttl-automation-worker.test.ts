import { resolve } from "node:path";

import { Contract, Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadTtlConfig } from "../src/ttl/config/schema.js";
import type { TtlRenewalAttempt } from "../src/ttl/domain/renewal-attempt.js";
import type { TtlRenewalBatch } from "../src/ttl/domain/renewal-plan.js";
import type { TtlAuditSnapshot } from "../src/ttl/domain/ttl-target.js";
import { TtlMetrics } from "../src/ttl/observability/metrics.js";
import { TtlAuditService } from "../src/ttl/services/audit-service.js";
import {
  TtlAutomationWorker,
  ttlAutomationPolicyFingerprint,
} from "../src/ttl/services/automation-worker.js";
import type { TtlRenewalExecutionHooks } from "../src/ttl/services/renewal-execution-service.js";
import { TtlSqliteStore } from "../src/ttl/storage/sqlite-store.js";

const keeper = Keypair.random();

function config(overrides: Record<string, string> = {}) {
  return loadTtlConfig({
    LUCENT_ENV: "local",
    LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/local-deployment.json"),
    TTL_EXECUTION_ENABLED: "true",
    TTL_SUBMIT_ENABLED: "true",
    TTL_AUTOMATION_ENABLED: "true",
    TTL_OPERATOR_TOKEN: "operator-token-that-is-at-least-32-characters",
    TTL_KEEPER_SECRET: keeper.secret(),
    TTL_WARNING_LEDGERS: "300",
    TTL_RENEWAL_LEDGERS: "200",
    TTL_CRITICAL_LEDGERS: "100",
    TTL_EMERGENCY_LEDGERS: "50",
    TTL_TARGET_LEDGERS: "1000",
    TTL_AUTOMATION_INTERVAL_MS: "60000",
    TTL_LOG_LEVEL: "silent",
    ...overrides,
  });
}

function snapshot(): TtlAuditSnapshot {
  const deployment = config().deployment;
  const key = new Contract(deployment.starUsd.sac).getFootprint().toXDR("base64");
  return {
    observedAt: new Date().toISOString(),
    latestLedger: 500n,
    staticInventoryComplete: true,
    persistentCoverage: "complete",
    productionReady: true,
    blockers: [],
    targets: [
      {
        id: `instance:${deployment.starUsd.sac}`,
        kind: "asset_instance",
        ledgerKeyXdr: key,
        contractId: deployment.starUsd.sac,
        wasmHash: null,
        roles: ["starUsdSac"],
        branchIds: [],
        expectedWasmHash: null,
        actualWasmHash: null,
        latestLedger: 500n,
        liveUntilLedger: 600n,
        remainingLedgers: 100n,
        state: "renewal",
      },
    ],
  };
}

function confirmedAttempt(id: string, batch: TtlRenewalBatch): TtlRenewalAttempt {
  const now = new Date().toISOString();
  return {
    id,
    networkFingerprint: "ab".repeat(32),
    sourceAccount: keeper.publicKey(),
    planFingerprint: batch.fingerprint,
    targetIds: batch.targets.map((target) => target.id),
    ledgerKeys: batch.targets.map((target) => target.ledgerKeyXdr),
    extendTo: batch.extendTo,
    state: "Confirmed",
    preflightJson: "{}",
    simulationLedger: 501n,
    simulationResultJson: "{}",
    signedEnvelopeXdr: "AAAA",
    transactionHash: "cd".repeat(32),
    sourceSequence: 1n,
    minTime: 0n,
    maxTime: 2_000_000_000n,
    inclusionFee: 100n,
    resourceFee: 400n,
    totalFee: 500n,
    actualFeeStroops: 500n,
    sendStartedAt: now,
    submissionStatus: "PENDING",
    submissionResponseJson: "{}",
    confirmedLedger: 502n,
    postconditionJson: "{}",
    errorClassification: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  };
}

describe("TTL automation worker", () => {
  it("changes the approval fingerprint for execution-critical policy changes", () => {
    const execution = {
      networkFingerprint: "ab".repeat(32),
      sourceAccount: keeper.publicKey(),
    };
    const baseline = ttlAutomationPolicyFingerprint(config(), execution);
    const changedFee = ttlAutomationPolicyFingerprint(
      config({
        TTL_MAX_TRANSACTION_FEE_STROOPS: "20000000",
        TTL_EMERGENCY_BUDGET_STROOPS: "200000000",
      }),
      execution,
    );
    const changedQuorum = ttlAutomationPolicyFingerprint(
      config({
        LUCENT_RPC_URLS: "http://localhost:8000/soroban/rpc,http://localhost:8001/soroban/rpc",
        TTL_RESOLUTION_RPC_QUORUM: "2",
      }),
      execution,
    );

    expect(baseline).toMatch(/^[a-f0-9]{64}$/);
    expect(changedFee).not.toBe(baseline);
    expect(changedQuorum).not.toBe(baseline);
  });

  it("auto-pauses a previously approved database when execution policy changes", () => {
    const store = new TtlSqliteStore(":memory:");
    const baselineConfig = config();
    store.initialize(baselineConfig.deployment);
    const execution = {
      networkFingerprint: "ab".repeat(32),
      sourceAccount: keeper.publicKey(),
      recoverActive: async () => null,
      run: async () => {
        throw new Error("not used");
      },
    };
    const service = new TtlAuditService(
      { audit: async () => snapshot() },
      store,
      60_000,
      new TtlMetrics("local"),
      { info: () => undefined, warn: () => undefined },
    );
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
    new TtlAutomationWorker(
      baselineConfig,
      service,
      execution,
      store,
      new TtlMetrics("local"),
      logger,
    );
    const approved = store.getControl().policyFingerprint;
    if (!approved) throw new Error("test policy fingerprint was not bound");
    store.setPaused(false, approved);

    new TtlAutomationWorker(
      config({ TTL_TX_TIMEOUT_SECONDS: "180" }),
      service,
      execution,
      store,
      new TtlMetrics("local"),
      logger,
    );

    expect(store.getControl()).toMatchObject({
      paused: true,
      lastAction: "policy-change-auto-pause",
    });
    store.close();
  });

  it("starts paused and renews only after an explicit policy-bound resume", async () => {
    const appConfig = config();
    const store = new TtlSqliteStore(":memory:");
    store.initialize(appConfig.deployment);
    const metrics = new TtlMetrics("local");
    const service = new TtlAuditService({ audit: async () => snapshot() }, store, 60_000, metrics, {
      info: () => undefined,
      warn: () => undefined,
    });
    let runs = 0;
    const execution = {
      networkFingerprint: "ab".repeat(32),
      sourceAccount: keeper.publicKey(),
      recoverActive: async () => null,
      run: async (batch: TtlRenewalBatch, hooks: TtlRenewalExecutionHooks, id?: string) => {
        await hooks.authorizeSubmission?.();
        runs += 1;
        return {
          mode: "submitted" as const,
          attempt: confirmedAttempt(id ?? "missing", batch),
          postcondition: snapshot(),
        };
      },
    };
    const worker = new TtlAutomationWorker(appConfig, service, execution, store, metrics, {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    });
    await service.start();
    await worker.start();
    expect(worker.status()).toMatchObject({ paused: true, policyReady: false });
    expect(runs).toBe(0);

    await worker.resume();
    await worker.tick();
    expect(runs).toBe(1);
    expect(worker.status()).toMatchObject({ paused: false, lastError: null, candidateCount: 1 });

    await worker.stop();
    await service.stop();
    store.close();
  });

  it("rechecks the durable pause immediately before the signature boundary", async () => {
    const appConfig = config();
    const store = new TtlSqliteStore(":memory:");
    store.initialize(appConfig.deployment);
    const metrics = new TtlMetrics("local");
    const service = new TtlAuditService({ audit: async () => snapshot() }, store, 60_000, metrics, {
      info: () => undefined,
      warn: () => undefined,
    });
    let pauseBeforeAuthorize: () => void = () => undefined;
    const execution = {
      networkFingerprint: "ef".repeat(32),
      sourceAccount: keeper.publicKey(),
      recoverActive: async () => null,
      run: async (batch: TtlRenewalBatch, hooks: TtlRenewalExecutionHooks, id?: string) => {
        pauseBeforeAuthorize();
        await hooks.authorizeSubmission?.();
        return {
          mode: "submitted" as const,
          attempt: confirmedAttempt(id ?? "missing", batch),
          postcondition: snapshot(),
        };
      },
    };
    const worker = new TtlAutomationWorker(appConfig, service, execution, store, metrics, {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    });
    pauseBeforeAuthorize = () => worker.pause();
    await service.start();
    await worker.resume();
    await worker.start();
    expect(worker.status().paused).toBe(true);
    expect(worker.status().lastError).toMatch(/paused before signing/);

    await worker.stop();
    await service.stop();
    store.close();
  });
});
