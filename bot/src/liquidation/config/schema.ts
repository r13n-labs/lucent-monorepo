import { resolve } from "node:path";

import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

import { loadDeploymentManifest } from "../../shared/config/deployment-loader.js";
import {
  booleanString,
  optionalNonEmptyString,
  parseHeaders,
} from "../../shared/config/environment.js";
import { resolveRpcLimiterConfig, rpcLimiterFields } from "../../shared/config/rpc-limiter.js";
import { FEE_PERCENTILES } from "../../shared/domain/transaction-policy.js";
import { lensEnvironmentFields, resolveLensConfig } from "../../shared/stellar/lens/lens-config.js";
import type { AppConfig } from "./types.js";

// The liquidation keeper is the one that must see a refresh within a ledger, so it gets the largest
// share of a small plan.
const limiterFields = rpcLimiterFields({ maxConcurrency: 4, requestsPerSecond: 5 });

const environmentSchema = z.object({
  LUCENT_ENV: z.enum(["local", "testnet", "mainnet"]).default("local"),
  LUCENT_DEPLOYMENT_FILE: z.string().min(1),
  LUCENT_RPC_URLS: z.string().optional(),
  LUCENT_SUBMIT_RPC_URL: z.string().url().optional(),
  LUCENT_HORIZON_URL: z.string().url().optional(),
  LUCENT_NETWORK_PASSPHRASE: z.string().min(1).optional(),
  LUCENT_RPC_HEADERS_FILE: z.string().min(1).optional(),
  LUCENT_SUBMIT_RPC_HEADERS_FILE: z.string().min(1).optional(),
  VIEWER_PUBLIC_KEY: z.string().min(1),
  LIQUIDATOR_SECRET: optionalNonEmptyString,
  EXECUTION_ENABLED: booleanString,
  ALLOW_TESTNET_EXECUTION: booleanString,
  ALLOW_MAINNET_EXECUTION: booleanString,
  DATA_PATH: z.string().min(1).default("./data/lucent-liquidation.sqlite"),
  POLL_INTERVAL_MS: z.coerce.number().int().min(1_000).default(5_000),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().min(10_000).default(300_000),
  // getHealth probe of every read RPC. Each poll already proves the RPC answers, so this only
  // detects an RPC that answers while unhealthy (behind); execution re-checks before it signs.
  RPC_PROBE_INTERVAL_MS: z.coerce.number().int().min(5_000).default(30_000),
  // Pacing of this keeper's requests to the RPC; see README "RPC request limiter". The three
  // keepers share one provider plan, so their requests-per-second values must sum to less than it.
  RPC_MAX_CONCURRENCY: limiterFields.maxConcurrency,
  RPC_MAX_REQUESTS_PER_SECOND: limiterFields.requestsPerSecond,
  RPC_QUEUE_TIMEOUT_MS: limiterFields.queueTimeoutMs,
  RPC_EXECUTION_QUEUE_TIMEOUT_MS: limiterFields.executionQueueTimeoutMs,
  RPC_READ_RETRIES: limiterFields.readRetries,
  EVENT_PAGE_SIZE: z.coerce.number().int().min(1).max(1_000).default(200),
  EVENT_REPLAY_MAX_PAGES: z.coerce.number().int().min(1).max(1_000).default(50),
  MAX_EVENT_LAG_LEDGERS: z.coerce.bigint().min(0n).default(20n),
  WORKER_RESTART_BASE_MS: z.coerce.number().int().min(100).max(60_000).default(1_000),
  WORKER_RESTART_MAX_MS: z.coerce.number().int().min(1_000).max(300_000).default(60_000),
  MAX_TRAVERSAL_NODES: z.coerce.number().int().min(1).max(1_000_000).default(10_000),
  READ_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
  WARNING_RATIO_BPS: z.coerce.bigint().min(10_000n).max(100_000n).default(11_000n),
  TX_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(600).default(120),
  AUTH_LEDGER_TTL: z.coerce.number().int().min(10).max(1_000).default(100),
  MIN_INCLUSION_FEE_STROOPS: z.coerce.bigint().min(100n).default(100n),
  INCLUSION_FEE_PERCENTILE: z.enum(FEE_PERCENTILES).or(z.literal("off")).default("p50"),
  INCLUSION_FEE_MULTIPLIER_BPS: z.coerce.bigint().min(10_000n).max(50_000n).default(12_000n),
  INCLUSION_FEE_FLAT_STROOPS: z.coerce.bigint().min(0n).default(0n),
  MAX_TRANSACTION_FEE_STROOPS: z.coerce.bigint().min(100n).default(10_000_000n),
  MIN_SIGNER_BALANCE_STROOPS: z.coerce.bigint().min(0n).default(50_000_000n),
  SIGNER_LEASE_SECONDS: z.coerce.number().int().min(15).max(300).default(30),
  RESOLUTION_RPC_QUORUM: z.coerce.number().int().min(1).max(10).default(1),
  CONFIRMATION_POLL_MS: z.coerce.number().int().min(250).max(10_000).default(800),
  FAST_MODE: booleanString,
  PORT: z.coerce.number().int().min(1).max(65_535).default(3_000),
  HOST: z.string().min(1).default("0.0.0.0"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  ALERT_COOLDOWN_MS: z.coerce.number().int().min(1_000).max(86_400_000).default(60_000),
  LOKI_HOST: z.string().url().optional(),
  LOKI_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  LOKI_BASIC_AUTH: optionalNonEmptyString,
  BOT_TELEGRAM_TOKEN: optionalNonEmptyString,
  TELEGRAM_ADMIN_CHAT_IDS: z.string().optional(),
  LOG_TELEGRAM_TOKEN: optionalNonEmptyString,
  LOG_TELEGRAM_CHAT_ID: optionalNonEmptyString,
  ...lensEnvironmentFields,
});

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = environmentSchema.parse(environment);
  if (!StrKey.isValidEd25519PublicKey(parsed.VIEWER_PUBLIC_KEY)) {
    throw new Error("VIEWER_PUBLIC_KEY must be a valid Stellar public key");
  }
  if (parsed.EXECUTION_ENABLED) {
    if (!parsed.LIQUIDATOR_SECRET || !StrKey.isValidEd25519SecretSeed(parsed.LIQUIDATOR_SECRET)) {
      throw new Error("LIQUIDATOR_SECRET must be a valid Stellar secret when execution is enabled");
    }
    if (parsed.LUCENT_ENV === "mainnet" && !parsed.ALLOW_MAINNET_EXECUTION) {
      throw new Error(
        "mainnet execution requires ALLOW_MAINNET_EXECUTION=true (local secret key signing; see bot/docs/mainnet-relaxed-rules.md)",
      );
    }
    if (parsed.LUCENT_ENV === "testnet" && !parsed.ALLOW_TESTNET_EXECUTION) {
      throw new Error("testnet execution requires ALLOW_TESTNET_EXECUTION=true");
    }
  }
  if (parsed.FAST_MODE && parsed.LUCENT_ENV !== "local") {
    throw new Error("FAST_MODE is restricted to local development");
  }
  if (parsed.WORKER_RESTART_MAX_MS < parsed.WORKER_RESTART_BASE_MS) {
    throw new Error("WORKER_RESTART_MAX_MS must be at least WORKER_RESTART_BASE_MS");
  }
  if ((parsed.LOG_TELEGRAM_TOKEN === undefined) !== (parsed.LOG_TELEGRAM_CHAT_ID === undefined)) {
    throw new Error("LOG_TELEGRAM_TOKEN and LOG_TELEGRAM_CHAT_ID must be configured together");
  }

  const rpcUrls = (parsed.LUCENT_RPC_URLS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const deployment = loadDeploymentManifest(parsed.LUCENT_DEPLOYMENT_FILE, {
    environment: parsed.LUCENT_ENV,
    rpcUrls,
    submitRpcUrl: parsed.LUCENT_SUBMIT_RPC_URL ?? null,
    networkPassphrase: parsed.LUCENT_NETWORK_PASSPHRASE ?? null,
    horizonUrl: parsed.LUCENT_HORIZON_URL ?? null,
  });

  if (parsed.RESOLUTION_RPC_QUORUM > deployment.rpcUrls.length)
    throw new Error("RESOLUTION_RPC_QUORUM exceeds the configured read RPC count");

  return {
    runtime: {
      environment: parsed.LUCENT_ENV,
      deploymentFile: deployment.manifestPath,
      viewerPublicKey: parsed.VIEWER_PUBLIC_KEY,
      executionEnabled: parsed.EXECUTION_ENABLED,
      allowTestnetExecution: parsed.ALLOW_TESTNET_EXECUTION,
      liquidatorSecret: parsed.LIQUIDATOR_SECRET ?? null,
      dataPath: resolve(parsed.DATA_PATH),
      pollIntervalMs: parsed.POLL_INTERVAL_MS,
      reconcileIntervalMs: parsed.RECONCILE_INTERVAL_MS,
      rpcProbeIntervalMs: parsed.RPC_PROBE_INTERVAL_MS,
      rpcLimiter: resolveRpcLimiterConfig({
        maxConcurrency: parsed.RPC_MAX_CONCURRENCY,
        requestsPerSecond: parsed.RPC_MAX_REQUESTS_PER_SECOND,
        queueTimeoutMs: parsed.RPC_QUEUE_TIMEOUT_MS,
        executionQueueTimeoutMs: parsed.RPC_EXECUTION_QUEUE_TIMEOUT_MS,
        readRetries: parsed.RPC_READ_RETRIES,
      }),
      eventPageSize: parsed.EVENT_PAGE_SIZE,
      eventReplayMaxPages: parsed.EVENT_REPLAY_MAX_PAGES,
      maxEventLagLedgers: parsed.MAX_EVENT_LAG_LEDGERS,
      workerRestartBaseMs: parsed.WORKER_RESTART_BASE_MS,
      workerRestartMaxMs: parsed.WORKER_RESTART_MAX_MS,
      maxTraversalNodes: parsed.MAX_TRAVERSAL_NODES,
      readConcurrency: parsed.READ_CONCURRENCY,
      warningRatioBps: parsed.WARNING_RATIO_BPS,
      transactionTimeoutSeconds: parsed.TX_TIMEOUT_SECONDS,
      authLedgerTtl: parsed.AUTH_LEDGER_TTL,
      minimumInclusionFeeStroops: parsed.MIN_INCLUSION_FEE_STROOPS,
      inclusionFeePercentile:
        parsed.INCLUSION_FEE_PERCENTILE === "off" ? null : parsed.INCLUSION_FEE_PERCENTILE,
      inclusionFeeMultiplierBps: parsed.INCLUSION_FEE_MULTIPLIER_BPS,
      inclusionFeeFlatStroops: parsed.INCLUSION_FEE_FLAT_STROOPS,
      maximumTransactionFeeStroops: parsed.MAX_TRANSACTION_FEE_STROOPS,
      minimumSignerBalanceStroops: parsed.MIN_SIGNER_BALANCE_STROOPS,
      signerLeaseSeconds: parsed.SIGNER_LEASE_SECONDS,
      confirmationPollMs: parsed.CONFIRMATION_POLL_MS,
      resolutionRpcQuorum: parsed.RESOLUTION_RPC_QUORUM,
      fastMode: parsed.FAST_MODE,
      port: parsed.PORT,
      host: parsed.HOST,
      logLevel: parsed.LOG_LEVEL,
      alertCooldownMs: parsed.ALERT_COOLDOWN_MS,
      lokiHost: parsed.LOKI_HOST ?? null,
      lokiLevel: parsed.LOKI_LEVEL,
      lokiBasicAuth: parsed.LOKI_BASIC_AUTH ?? null,
      botTelegramToken: parsed.BOT_TELEGRAM_TOKEN ?? null,
      telegramAdminChatIds: (parsed.TELEGRAM_ADMIN_CHAT_IDS ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
      logTelegramToken: parsed.LOG_TELEGRAM_TOKEN ?? null,
      logTelegramChatId: parsed.LOG_TELEGRAM_CHAT_ID ?? null,
      lens: resolveLensConfig(parsed),
      rpcHeaders: parseHeaders(parsed.LUCENT_RPC_HEADERS_FILE, "LUCENT_RPC_HEADERS_FILE"),
      submitRpcHeaders: parseHeaders(
        parsed.LUCENT_SUBMIT_RPC_HEADERS_FILE,
        "LUCENT_SUBMIT_RPC_HEADERS_FILE",
      ),
    },
    deployment,
  };
}
