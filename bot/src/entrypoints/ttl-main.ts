import { randomUUID } from "node:crypto";

import { AlertManager, NullAlertSink } from "../shared/observability/alert-manager.js";
import { TelegramAlertSink } from "../shared/observability/telegram-alert-sink.js";
import { RpcLimiterRegistry } from "../shared/stellar/rpc-limiter.js";
import { RpcPool } from "../shared/stellar/rpc-pool.js";
import { ProcessLock } from "../shared/storage/process-lock.js";
import { loadTtlConfig } from "../ttl/config/schema.js";
import { buildTtlApi } from "../ttl/observability/api.js";
import { TtlMetrics } from "../ttl/observability/metrics.js";
import { TtlAuditService } from "../ttl/services/audit-service.js";
import { TtlAutomationWorker } from "../ttl/services/automation-worker.js";
import { TtlDependencyMonitor } from "../ttl/services/dependency-monitor.js";
import { createTtlPersistentInventoryRuntime } from "../ttl/services/persistent-inventory-runtime.js";
import { TtlRenewalExecutionService } from "../ttl/services/renewal-execution-service.js";
import { StellarTtlRenewalExecutor } from "../ttl/stellar/renewal-executor.js";
import { StellarTtlAuditor } from "../ttl/stellar/ttl-auditor.js";
import { createTtlSigner } from "../ttl/stellar/ttl-signer-factory.js";
import { TtlSqliteStore } from "../ttl/storage/sqlite-store.js";

async function main(): Promise<void> {
  const config = loadTtlConfig();
  if (
    (config.runtime.executionEnabled || config.runtime.submitEnabled) &&
    !config.runtime.automationEnabled
  ) {
    throw new Error(
      "long-running TTL execution requires TTL_AUTOMATION_ENABLED=true; use the explicit one-shot command otherwise",
    );
  }
  const processLock = new ProcessLock(config.runtime.dataPath, randomUUID());
  processLock.acquire();
  process.once("exit", () => processLock.release());
  const store = new TtlSqliteStore(config.runtime.dataPath);
  store.initialize(config.deployment);
  const metrics = new TtlMetrics(config.runtime.environment);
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
  const submitRpcPool = config.runtime.automationEnabled
    ? new RpcPool([config.deployment.submitRpcUrl], config.runtime.submitRpcHeaders, {
        limiters: rpcLimiters,
        requestTimeoutMs: config.runtime.submitRpcTimeoutMs,
        failureThreshold: config.runtime.rpcFailureThreshold,
        cooldownMs: config.runtime.rpcCooldownMs,
        observer: metrics.rpcRequests.observer("submit"),
        trackTransportHealth: true,
      })
    : null;
  const persistentInventory = createTtlPersistentInventoryRuntime(config, rpcPool, store);
  const auditor = new StellarTtlAuditor(
    config.deployment,
    rpcPool,
    config.runtime.thresholds,
    config.runtime.rpcBatchSize,
    undefined,
    persistentInventory,
  );
  let logTarget: {
    info(data: unknown, message: string): void;
    warn(data: unknown, message: string): void;
    error(data: unknown, message: string): void;
  } | null = null;
  const service = new TtlAuditService(auditor, store, config.runtime.auditIntervalMs, metrics, {
    info: (data, message) => logTarget?.info(data, message),
    warn: (data, message) => logTarget?.warn(data, message),
  });
  const signer = createTtlSigner(config.runtime);
  const executor =
    config.runtime.automationEnabled && signer && config.runtime.signerPublicKey
      ? new StellarTtlRenewalExecutor({
          deployment: config.deployment,
          signer,
          sourcePublicKey: config.runtime.signerPublicKey,
          submitHeaders: config.runtime.submitRpcHeaders,
          feePolicy: {
            minimumInclusionFee: config.runtime.minimumInclusionFeeStroops,
            percentile: config.runtime.inclusionFeePercentile,
            multiplierBps: config.runtime.inclusionFeeMultiplierBps,
            flatIncrement: config.runtime.inclusionFeeFlatStroops,
            maximumTransactionFee: config.runtime.maximumTransactionFeeStroops,
          },
          transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
          submitRpcTimeoutMs: config.runtime.submitRpcTimeoutMs,
          ...(submitRpcPool ? { submitRpcPool } : {}),
          resolutionRpcPool: rpcPool,
          resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
        })
      : null;
  const execution = executor
    ? new TtlRenewalExecutionService(config, auditor, executor, store)
    : null;
  const logger = {
    info: (data: unknown, message: string) => logTarget?.info(data, message),
    warn: (data: unknown, message: string) => logTarget?.warn(data, message),
    error: (data: unknown, message: string) => logTarget?.error(data, message),
  };
  const automation = execution
    ? new TtlAutomationWorker(config, service, execution, store, metrics, logger)
    : null;
  automation?.setResumeReadinessCheck(async () => {
    const blockers: string[] = [];
    const readStatuses = await rpcPool.probeAll();
    if (
      readStatuses.filter((status) => status.healthy).length < config.runtime.resolutionRpcQuorum
    ) {
      blockers.push("read RPC availability is below the configured quorum");
    }
    const submitStatuses = await submitRpcPool?.probeAll();
    if (!submitStatuses?.some((status) => status.healthy)) {
      blockers.push("the pinned submit RPC is unavailable");
    }
    try {
      await signer?.assertReady();
    } catch {
      blockers.push("the TTL signer is unavailable");
    }
    try {
      const balance = await executor?.getSignerBalance();
      const required =
        config.runtime.minimumSignerBalanceStroops + config.runtime.maximumTransactionFeeStroops;
      if (balance === undefined || balance < required) {
        blockers.push("the TTL signer balance is below the configured floor and fee reserve");
      }
    } catch {
      blockers.push("the TTL signer balance could not be verified");
    }
    return blockers;
  });
  const app = buildTtlApi({
    config,
    service,
    metrics,
    rpcPool,
    store,
    ...(submitRpcPool ? { submitRpcPool } : {}),
    ...(signer ? { signer } : {}),
    ...(executor
      ? {
          signerBalance: () => executor.getSignerBalance(),
          minimumSignerBalanceStroops:
            config.runtime.minimumSignerBalanceStroops +
            config.runtime.maximumTransactionFeeStroops,
        }
      : {}),
    ...(automation ? { automation } : {}),
  });
  logTarget = app.log;
  const alertSink =
    config.runtime.logTelegramToken && config.runtime.logTelegramChatId
      ? new TelegramAlertSink(config.runtime.logTelegramToken, config.runtime.logTelegramChatId)
      : new NullAlertSink();
  const alerts = new AlertManager(alertSink, app.log, config.runtime.alertCooldownMs);
  service.setAlertManager(alerts);
  automation?.setAlertManager(alerts);
  const dependencyMonitor = new TtlDependencyMonitor({
    readRpcPool: rpcPool,
    ...(submitRpcPool ? { submitRpcPool } : {}),
    ...(signer ? { signer } : {}),
    ...(executor
      ? {
          signerBalance: () => executor.getSignerBalance(),
          minimumSignerBalanceStroops:
            config.runtime.minimumSignerBalanceStroops +
            config.runtime.maximumTransactionFeeStroops,
        }
      : {}),
    readRpcQuorum: config.runtime.resolutionRpcQuorum,
    intervalMs: Math.max(5_000, Math.min(config.runtime.auditIntervalMs, 60_000)),
    unresolvedAlertAfterMs: (config.runtime.transactionTimeoutSeconds + 30) * 1_000,
    unresolvedAttempts: () =>
      execution
        ? store.listActiveAttempts(execution.networkFingerprint, execution.sourceAccount).length
        : 0,
    metrics,
    alerts,
    logger: app.log,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "shutting down TTL auditor");
    await automation?.stop();
    await dependencyMonitor.stop();
    await service.stop();
    await app.close();
    store.close();
    processLock.release();
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  try {
    await app.listen({ host: config.runtime.host, port: config.runtime.port });
    await service.start();
    await dependencyMonitor.start();
    await automation?.start();
    app.log.info(
      {
        environment: config.runtime.environment,
        network: config.deployment.networkName,
        port: config.runtime.port,
        mode: automation ? "automated" : "persistent-audit",
        automationEnabled: config.runtime.automationEnabled,
        productionReady: service.status().snapshot?.productionReady ?? false,
      },
      "Lucent TTL auditor started",
    );
  } catch (error) {
    await automation?.stop();
    await dependencyMonitor.stop();
    await service.stop();
    await app.close();
    store.close();
    processLock.release();
    throw error;
  }
}

void main().catch((error) => {
  process.stderr.write(
    `lucent-ttl-bot failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
