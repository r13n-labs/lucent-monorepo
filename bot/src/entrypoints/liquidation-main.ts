import { randomUUID } from "node:crypto";

import { Keypair } from "@stellar/stellar-sdk";

import { loadConfig } from "../liquidation/config/schema.js";
import { buildApi } from "../liquidation/observability/api.js";
import { LokiLogStream } from "../liquidation/observability/loki-log-stream.js";
import { BotMetrics } from "../liquidation/observability/metrics.js";
import { TelegramBot } from "../liquidation/observability/telegram-bot.js";
import { AttemptRecoveryWorker } from "../liquidation/services/attempt-recovery-worker.js";
import { LedgerProgress } from "../liquidation/services/ledger-progress.js";
import {
  type ExecutionStatusProvider,
  idleExecutionStatus,
  LiquidationWorker,
} from "../liquidation/services/liquidation-worker.js";
import { OperatorCommandService } from "../liquidation/services/operator-command-service.js";
import { LiquidationSupervisor } from "../liquidation/services/supervisor.js";
import { StellarEventSource } from "../liquidation/stellar/event-source.js";
import { StellarLiquidationExecutor } from "../liquidation/stellar/liquidation-executor.js";
import { StellarLucentReader } from "../liquidation/stellar/lucent-reader.js";
import { SqliteStore } from "../liquidation/storage/sqlite-store.js";
import { mainnetLocalSecretWarning } from "../shared/config/mainnet-relaxed-rules.js";
import {
  AlertManager,
  CompositeAlertSink,
  NullAlertSink,
} from "../shared/observability/alert-manager.js";
import { reportDependency } from "../shared/observability/dependency-alert.js";
import { TelegramAlertSink } from "../shared/observability/telegram-alert-sink.js";
import { RpcLimiterRegistry } from "../shared/stellar/rpc-limiter.js";
import { RpcPool } from "../shared/stellar/rpc-pool.js";
import { throttleReadinessReason } from "../shared/stellar/rpc-throttle.js";
import { ProcessLock } from "../shared/storage/process-lock.js";

async function runLiquidationBot(): Promise<void> {
  const config = loadConfig();
  const store = new SqliteStore(config.runtime.dataPath);
  const metrics = new BotMetrics(config.runtime.environment);
  // One limiter per endpoint URL for the whole process, so the read and submit pools (and the
  // executors that share the submit pool's transport) draw on one budget.
  const rpcLimiters = new RpcLimiterRegistry(
    config.runtime.rpcLimiter,
    metrics.rpcRequests.limiterObserver(),
  );
  metrics.rpcRequests.observeLimiters(rpcLimiters);
  const rpcPool = new RpcPool(config.deployment.rpcUrls, config.runtime.rpcHeaders, {
    limiters: rpcLimiters,
    observer: metrics.rpcRequests.observer("read"),
  });
  // The one transport state of the pinned submit endpoint, for the executor (its per-tick signer
  // balance read included), the counters, the gate and readiness. Only built when something sends
  // through that endpoint: the executor, or the resolver of an unresolved attempt.
  const needsSubmitRpc =
    config.runtime.executionEnabled || store.listActiveLiquidationAttempts().length > 0;
  const submitRpcPool = needsSubmitRpc
    ? new RpcPool([config.deployment.submitRpcUrl], config.runtime.submitRpcHeaders, {
        limiters: rpcLimiters,
        // The executor's own default, which the liquidation config never overrode.
        requestTimeoutMs: 30_000,
        observer: metrics.rpcRequests.observer("submit"),
        trackTransportHealth: true,
      })
    : null;
  metrics.lens.recordConfigured(config.runtime.lens !== null);
  // Alerts need the API's logger, which needs the reader: the lens callbacks reach them lazily.
  let alertsRef: AlertManager | null = null;
  const reader = new StellarLucentReader(
    config.deployment,
    config.runtime.viewerPublicKey,
    rpcPool,
    config.runtime.rpcHeaders,
    config.runtime.lens
      ? {
          config: config.runtime.lens,
          observer: metrics.lens,
          onFallback: (branchId, reason, detail) => {
            void alertsRef?.incident({
              severity: "warn",
              eventClass: "lens_fallback",
              branchId,
              incidentKey: "lens",
              message: `lens monitoring reads fell back to individual reads: ${reason}`,
              fields: { reason, detail: detail.slice(0, 300) },
            });
          },
          onRecovered: (branchId) => {
            void alertsRef?.recover({
              severity: "info",
              eventClass: "lens_fallback",
              branchId,
              incidentKey: "lens",
              message: "lens monitoring reads are active again",
            });
          },
        }
      : null,
  );
  let liquidationWorker: LiquidationWorker | null = null;
  let recoveryWorker: AttemptRecoveryWorker | null = null;
  let processLock: ProcessLock | null = null;
  process.once("exit", () => processLock?.release());
  const executionStatus: ExecutionStatusProvider = {
    status: () => {
      if (liquidationWorker) return liquidationWorker.status();
      if (recoveryWorker) return recoveryWorker.status();
      return idleExecutionStatus(store, config.runtime.executionEnabled);
    },
  };
  const lokiLogStream = config.runtime.lokiHost
    ? new LokiLogStream(
        config.runtime.lokiHost,
        config.runtime.lokiLevel,
        config.runtime.lokiBasicAuth,
        config.runtime.environment,
        config.deployment.networkName,
      )
    : null;
  const ledgerProgress = new LedgerProgress();
  const app = buildApi({
    config,
    store,
    reader,
    metrics,
    rpcPool,
    ...(submitRpcPool ? { submitRpcPool } : {}),
    ledgerProgress,
    execution: executionStatus,
    ...(lokiLogStream ? { logStream: lokiLogStream } : {}),
  });
  const alertSinks = [];
  if (config.runtime.logTelegramToken && config.runtime.logTelegramChatId) {
    alertSinks.push(
      new TelegramAlertSink(config.runtime.logTelegramToken, config.runtime.logTelegramChatId),
    );
  }
  const alerts = new AlertManager(
    alertSinks.length > 0 ? new CompositeAlertSink(alertSinks) : new NullAlertSink(),
    app.log,
    config.runtime.alertCooldownMs,
  );
  alertsRef = alerts;
  const eventSource = new StellarEventSource(rpcPool, config.runtime.eventPageSize);
  const supervisor = new LiquidationSupervisor(
    config,
    reader,
    eventSource,
    store,
    metrics,
    alerts,
    app.log,
    ledgerProgress,
  );
  const commandService = new OperatorCommandService(
    config.deployment.branches,
    config.runtime.telegramAdminChatIds,
    reader,
    store,
    supervisor,
    config.runtime.warningRatioBps,
    executionStatus,
  );
  const telegramBot = config.runtime.botTelegramToken
    ? new TelegramBot(config.runtime.botTelegramToken, commandService, app.log)
    : null;
  const executorOptions = {
    resolutionRpcPool: rpcPool,
    resolutionRpcQuorum: config.runtime.resolutionRpcQuorum,
    deployment: config.deployment,
    submitHeaders: config.runtime.submitRpcHeaders,
    ...(submitRpcPool ? { submitRpcPool } : {}),
    feePolicy: {
      minimumInclusionFee: config.runtime.minimumInclusionFeeStroops,
      percentile: config.runtime.inclusionFeePercentile,
      multiplierBps: config.runtime.inclusionFeeMultiplierBps,
      flatIncrement: config.runtime.inclusionFeeFlatStroops,
      maximumTransactionFee: config.runtime.maximumTransactionFeeStroops,
    },
    transactionTimeoutSeconds: config.runtime.transactionTimeoutSeconds,
    authLedgerTtl: config.runtime.authLedgerTtl,
  };
  if (config.runtime.executionEnabled) {
    const secret = config.runtime.liquidatorSecret;
    if (!secret) throw new Error("liquidator secret is unavailable");
    const keypair = Keypair.fromSecret(secret);
    if (config.runtime.environment === "mainnet") {
      app.log.warn(mainnetLocalSecretWarning("liquidation", keypair.publicKey()));
    }
    processLock = new ProcessLock(config.runtime.dataPath, randomUUID());
    processLock.acquire();
    const executor = new StellarLiquidationExecutor({
      ...executorOptions,
      sourceKeypair: keypair,
    });
    liquidationWorker = new LiquidationWorker(
      config,
      reader,
      executor,
      supervisor.reconciler,
      store,
      metrics,
      app.log,
      alerts,
    );
  } else if (store.listActiveLiquidationAttempts().length > 0) {
    processLock = new ProcessLock(config.runtime.dataPath, randomUUID());
    processLock.acquire();
    const resolver = new StellarLiquidationExecutor({
      ...executorOptions,
      sourceKeypair: null,
    });
    recoveryWorker = new AttemptRecoveryWorker(
      config.deployment,
      resolver,
      supervisor.reconciler,
      store,
      metrics,
      app.log,
      config.runtime.signerLeaseSeconds,
      config.runtime.pollIntervalMs,
      alerts,
    );
  }
  let rpcProbeTimer: NodeJS.Timeout | null = null;

  let cleanup: Promise<void> | null = null;
  const teardown = (): Promise<void> =>
    (cleanup ??= (async () => {
      await supervisor.stop();
      await telegramBot?.stop();
      if (rpcProbeTimer) clearInterval(rpcProbeTimer);
      await liquidationWorker?.stop();
      await recoveryWorker?.stop();
      await app.close();
      await lokiLogStream?.stop();
      store.close();
      processLock?.release();
    })());
  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "shutting down");
    await teardown();
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  try {
    await app.listen({ host: config.runtime.host, port: config.runtime.port });
    metrics.recordRpcStatuses(await rpcPool.probeAll());
    rpcProbeTimer = setInterval(() => {
      void rpcPool
        .probeAll()
        .then(async (statuses) => {
          metrics.recordRpcStatuses(statuses);
          const throttled = throttleReadinessReason(statuses);
          await reportDependency(alerts, {
            healthy: throttled !== "rpc quota exhausted",
            eventClass: "rpc_provider",
            incidentKey: "quota-exhausted",
            incidentMessage:
              "The RPC provider reports the plan quota as exhausted; the keeper is not polling",
            recoveryMessage: "The RPC provider quota is available again",
          });
          await reportDependency(alerts, {
            healthy: throttled === null,
            eventClass: "rpc_provider",
            incidentKey: "rate-limited",
            incidentMessage: "The RPC provider is rate limiting the keeper; polling is backing off",
            recoveryMessage: "The RPC provider stopped rate limiting the keeper",
            severity: "warn",
          });
        })
        .catch((error: unknown) => {
          app.log.error(
            { error: error instanceof Error ? error.message : String(error) },
            "RPC provider status reporting failed",
          );
        });
    }, config.runtime.rpcProbeIntervalMs);
    app.log.info(
      {
        environment: config.runtime.environment,
        network: config.deployment.networkName,
        branches: config.deployment.branches.map((branch) => branch.id),
        executionEnabled: config.runtime.executionEnabled,
      },
      "Lucent liquidation bot started",
    );
    await supervisor.start();
    await recoveryWorker?.start();
    await liquidationWorker?.start();
    telegramBot?.start();
  } catch (error) {
    await teardown();
    throw error;
  }
}

void runLiquidationBot().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`lucent-liquidation-bot failed: ${message}\n`);
  process.exitCode = 1;
});
