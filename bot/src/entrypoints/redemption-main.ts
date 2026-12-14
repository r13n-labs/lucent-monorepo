import { randomUUID } from "node:crypto";

import { loadRedemptionConfig } from "../redemption/config/schema.js";
import { buildRedemptionApi } from "../redemption/observability/api.js";
import { RedemptionMetrics } from "../redemption/observability/metrics.js";
import type { Ed25519Signer } from "../redemption/ports/ed25519-signer.js";
import { RedemptionAutomationWorker } from "../redemption/services/automation-worker.js";
import { RedemptionCycleAutomationWorker } from "../redemption/services/cycle-automation-worker.js";
import { RedemptionCycleService } from "../redemption/services/cycle-service.js";
import { RedemptionDependencyMonitor } from "../redemption/services/dependency-monitor.js";
import { RedemptionExecutionService } from "../redemption/services/execution-service.js";
import { RedemptionMonitor } from "../redemption/services/monitor.js";
import { SwapExecutionService } from "../redemption/services/swap-execution-service.js";
import { StellarAquariusSwapExecutor } from "../redemption/stellar/aquarius-swap-executor.js";
import { StellarRedemptionExecutor } from "../redemption/stellar/redemption-executor.js";
import { StellarRedemptionReader } from "../redemption/stellar/redemption-reader.js";
import { createRedemptionSigner } from "../redemption/stellar/redemption-signer-factory.js";
import { RedemptionSqliteStore } from "../redemption/storage/sqlite-store.js";
import { AlertManager, NullAlertSink } from "../shared/observability/alert-manager.js";
import { TelegramAlertSink } from "../shared/observability/telegram-alert-sink.js";
import { RpcLimiterRegistry } from "../shared/stellar/rpc-limiter.js";
import { RpcPool } from "../shared/stellar/rpc-pool.js";
import { ProcessLock } from "../shared/storage/process-lock.js";

async function main(): Promise<void> {
  const config = loadRedemptionConfig();
  if (
    (config.runtime.executionEnabled || config.runtime.submitEnabled) &&
    !config.runtime.automationEnabled
  ) {
    throw new Error(
      "long-running execution requires REDEMPTION_AUTOMATION_ENABLED=true; use the explicit one-shot executor command otherwise",
    );
  }
  const metrics = new RedemptionMetrics(config.runtime.environment, config.runtime.maximumFee);
  // One limiter per endpoint URL for the whole process, so the read and submit pools (and the
  // executors that share the submit pool's transport) draw on one budget.
  const rpcLimiters = new RpcLimiterRegistry(
    config.runtime.rpcLimiter,
    metrics.rpcRequests.limiterObserver(),
  );
  metrics.rpcRequests.observeLimiters(rpcLimiters);
  const rpcPool = new RpcPool(config.deployment.rpcUrls, config.runtime.rpcHeaders, {
    limiters: rpcLimiters,
    requestTimeoutMs: config.runtime.rpcTimeoutMs,
    failureThreshold: config.runtime.rpcFailureThreshold,
    cooldownMs: config.runtime.rpcCooldownMs,
    observer: metrics.rpcRequests.observer("read"),
  });
  // The one transport state of the pinned submit endpoint: the executors below send through this
  // pool's client, so their requests are counted, gated by its back-off and visible to readiness
  // and the probes without waiting for the next probe.
  const submitRpcPool =
    config.runtime.executionEnabled || config.runtime.automationEnabled
      ? new RpcPool([config.deployment.submitRpcUrl], config.runtime.submitRpcHeaders, {
          limiters: rpcLimiters,
          requestTimeoutMs: config.runtime.submitRpcTimeoutMs,
          failureThreshold: config.runtime.rpcFailureThreshold,
          cooldownMs: config.runtime.rpcCooldownMs,
          observer: metrics.rpcRequests.observer("submit"),
          trackTransportHealth: true,
        })
      : null;
  metrics.lens.recordConfigured(config.runtime.lens !== null);
  // Alerts are built after the API; the lens callbacks reach them lazily.
  let alertsRef: AlertManager | null = null;
  const reader = new StellarRedemptionReader(
    config.deployment,
    config.runtime.viewerPublicKey,
    rpcPool,
    config.runtime.rpcHeaders,
    config.runtime.lens
      ? {
          config: config.runtime.lens,
          observer: metrics.lens,
          onFallback: (_scope, reason, detail) => {
            void alertsRef?.incident({
              severity: "warn",
              eventClass: "lens_fallback",
              branchId: null,
              incidentKey: "lens",
              message: `lens monitoring reads fell back to individual reads: ${reason}`,
              fields: { reason, detail: detail.slice(0, 300) },
            });
          },
          onRecovered: () => {
            void alertsRef?.recover({
              severity: "info",
              eventClass: "lens_fallback",
              branchId: null,
              incidentKey: "lens",
              message: "lens monitoring reads are active again",
            });
          },
        }
      : null,
  );
  let logTarget: {
    info(data: unknown, message: string): void;
    warn(data: unknown, message: string): void;
    error(data: unknown, message: string): void;
  } | null = null;
  const monitor = new RedemptionMonitor(
    reader,
    config.runtime.aquarius?.sizing?.minimumAmount ?? config.runtime.amount,
    config.runtime.pollIntervalMs,
    metrics,
    {
      info: (data, message) => logTarget?.info(data, message),
      warn: (data, message) => logTarget?.warn(data, message),
    },
    Math.floor(config.runtime.maxSnapshotAgeMs / 2),
  );
  let store: RedemptionSqliteStore | null = null;
  let processLock: ProcessLock | null = null;
  let signer: Ed25519Signer | null = null;
  let recoveryContext: { networkFingerprint: string; sourceAccount: string } | null = null;
  let automation: RedemptionAutomationWorker | RedemptionCycleAutomationWorker | null = null;
  process.once("exit", () => processLock?.release());
  if (config.runtime.automationEnabled) {
    signer = createRedemptionSigner(config.runtime);
    if (!signer) throw new Error("redemption signer is unavailable");
    processLock = new ProcessLock(config.runtime.dataPath, randomUUID());
    processLock.acquire();
    store = new RedemptionSqliteStore(config.runtime.dataPath);
    store.verifyIntegrity();
    const feePolicy = {
      minimumInclusionFee: config.runtime.minimumInclusionFeeStroops,
      percentile: config.runtime.inclusionFeePercentile,
      multiplierBps: config.runtime.inclusionFeeMultiplierBps,
      flatIncrement: config.runtime.inclusionFeeFlatStroops,
      maximumTransactionFee: config.runtime.maximumTransactionFeeStroops,
    };
    const executor = new StellarRedemptionExecutor({
      deployment: config.deployment,
      signer,
      submitHeaders: config.runtime.submitRpcHeaders,
      feePolicy,
      transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
      authLedgerTtl: config.runtime.authLedgerTtl,
      submitRpcTimeoutMs: config.runtime.submitRpcTimeoutMs,
      ...(submitRpcPool ? { submitRpcPool } : {}),
      resolutionRpcPool: rpcPool,
      resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
    });
    const execution = new RedemptionExecutionService(config, reader, executor, store);
    recoveryContext = {
      networkFingerprint: execution.networkFingerprint,
      sourceAccount: execution.sourceAccount,
    };
    const logger = {
      info: (data: unknown, message: string) => logTarget?.info(data, message),
      warn: (data: unknown, message: string) => logTarget?.warn(data, message),
      error: (data: unknown, message: string) => logTarget?.error(data, message),
    };
    if (config.runtime.fundingMode === "aquarius") {
      const aquarius = config.runtime.aquarius;
      if (!aquarius || !config.runtime.cycleExecutionEnabled) {
        throw new Error("Aquarius automation requires the full-cycle execution gate");
      }
      const swapExecutor = new StellarAquariusSwapExecutor({
        deployment: config.deployment,
        aquarius,
        signer,
        submitHeaders: config.runtime.submitRpcHeaders,
        feePolicy,
        transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
        submitRpcTimeoutMs: config.runtime.submitRpcTimeoutMs,
        ...(submitRpcPool ? { submitRpcPool } : {}),
        resolutionRpcPool: rpcPool,
        resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
      });
      const swapExecution = new SwapExecutionService(
        execution.networkFingerprint,
        swapExecutor,
        store,
        {
          submitEnabled: true,
          maximumTransactionFee: config.runtime.maximumTransactionFeeStroops,
          transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
          confirmationPollMs: config.runtime.confirmationPollMs,
        },
      );
      const cycles = new RedemptionCycleService(
        config,
        reader,
        swapExecutor,
        swapExecution,
        execution,
        store,
      );
      automation = new RedemptionCycleAutomationWorker(config, cycles, store, metrics, logger);
    } else {
      automation = new RedemptionAutomationWorker(config, execution, store, metrics, logger);
    }
  }
  const app = buildRedemptionApi({
    config,
    reader,
    metrics,
    rpcPool,
    ...(submitRpcPool ? { submitRpcPool } : {}),
    monitor,
    ...(signer ? { signer } : {}),
    ...(automation ? { automation } : {}),
  });
  logTarget = app.log;
  const alertSink =
    config.runtime.logTelegramToken && config.runtime.logTelegramChatId
      ? new TelegramAlertSink(config.runtime.logTelegramToken, config.runtime.logTelegramChatId)
      : new NullAlertSink();
  const alerts = new AlertManager(alertSink, app.log, config.runtime.alertCooldownMs);
  alertsRef = alerts;
  automation?.setAlertManager(alerts);
  const dependencyMonitor = new RedemptionDependencyMonitor({
    readRpcPool: rpcPool,
    ...(submitRpcPool ? { submitRpcPool } : {}),
    ...(signer ? { signer } : {}),
    metrics,
    alerts,
    intervalMs: config.runtime.dependencyPollIntervalMs,
    readRpcQuorum: config.runtime.resolutionRpcQuorum,
    unresolvedAlertAfterMs: (config.runtime.transactionTimeoutSeconds + 30) * 1_000,
    recoveryRisk: () => {
      if (!store || !recoveryContext) return { unresolvedRecords: 0, exposureLatched: false };
      const unresolvedRecords =
        store.listActive(recoveryContext.networkFingerprint, recoveryContext.sourceAccount).length +
        store.listActiveSwaps(recoveryContext.networkFingerprint, recoveryContext.sourceAccount)
          .length;
      const exposureLatched =
        store.latestManualInterventionCycle(
          recoveryContext.networkFingerprint,
          recoveryContext.sourceAccount,
        ) !== null;
      return { unresolvedRecords, exposureLatched };
    },
    logger: app.log,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "shutting down redemption service");
    await automation?.stop();
    await dependencyMonitor.stop();
    await monitor.stop();
    await app.close();
    store?.close();
    processLock?.release();
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  try {
    await app.listen({ host: config.runtime.host, port: config.runtime.port });
    await dependencyMonitor.start();
    await monitor.start();
    await automation?.start();
    app.log.info(
      {
        environment: config.runtime.environment,
        network: config.deployment.networkName,
        port: config.runtime.port,
        automationEnabled: config.runtime.automationEnabled,
        fundingMode: config.runtime.fundingMode,
      },
      "Lucent redemption service started",
    );
  } catch (error) {
    await automation?.stop();
    await dependencyMonitor.stop();
    await monitor.stop();
    await app.close();
    store?.close();
    processLock?.release();
    throw error;
  }
}

void main().catch((error) => {
  process.stderr.write(
    `lucent-redemption-bot failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
