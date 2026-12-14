import { isAbsolute, resolve } from "node:path";

import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

import { loadDeploymentManifest } from "../../shared/config/deployment-loader.js";
import {
  booleanString,
  optionalNonEmptyString,
  parseHeaders,
} from "../../shared/config/environment.js";
import { resolveRpcLimiterConfig, rpcLimiterFields } from "../../shared/config/rpc-limiter.js";
import { FEE_PERCENTILES } from "../../shared/domain/transaction-policy.js";
import type { TtlAppConfig } from "./types.js";

// The TTL keeper sends a handful of requests an hour, so it takes the smallest share of a plan.
const limiterFields = rpcLimiterFields({ maxConcurrency: 2, requestsPerSecond: 1 });

const environmentSchema = z.object({
  LUCENT_ENV: z.enum(["local", "testnet", "mainnet"]).default("local"),
  LUCENT_DEPLOYMENT_FILE: z.string().min(1),
  LUCENT_RPC_URLS: z.string().optional(),
  LUCENT_SUBMIT_RPC_URL: z.string().url().optional(),
  LUCENT_HORIZON_URL: z.string().url().optional(),
  LUCENT_NETWORK_PASSPHRASE: z.string().min(1).optional(),
  LUCENT_RPC_HEADERS_FILE: z.string().min(1).optional(),
  LUCENT_SUBMIT_RPC_HEADERS_FILE: z.string().min(1).optional(),
  TTL_DATA_PATH: z.string().min(1).default("./data/lucent-ttl.sqlite"),
  TTL_INVENTORY_SEED_FILE: optionalNonEmptyString,
  TTL_INVENTORY_SEED_SHA256: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  ),
  TTL_AUDIT_INTERVAL_MS: z.coerce.number().int().min(1_000).default(3_600_000),
  TTL_MAX_SNAPSHOT_AGE_MS: z.coerce.number().int().min(1_000).default(7_200_000),
  TTL_EVENT_PAGE_SIZE: z.coerce.number().int().min(1).max(1_000).default(200),
  TTL_EVENT_REPLAY_MAX_PAGES: z.coerce.number().int().min(1).max(10_000).default(50),
  TTL_MAX_INVENTORY_PROOF_AGE_LEDGERS: z.coerce.bigint().min(0n).default(20n),
  TTL_MAX_PERSISTENT_TROVE_IDS: z.coerce.number().int().min(1).max(1_000_000).default(100_000),
  TTL_RPC_BATCH_SIZE: z.coerce.number().int().min(1).max(200).default(50),
  TTL_RPC_TIMEOUT_MS: z.coerce.number().int().min(250).max(120_000).default(10_000),
  TTL_RPC_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(100).default(2),
  TTL_RPC_COOLDOWN_MS: z.coerce.number().int().min(0).max(3_600_000).default(30_000),
  // Pacing of this keeper's requests to the RPC; see README "RPC request limiter". The three
  // keepers share one provider plan, so their requests-per-second values must sum to less than it.
  TTL_RPC_MAX_CONCURRENCY: limiterFields.maxConcurrency,
  TTL_RPC_MAX_REQUESTS_PER_SECOND: limiterFields.requestsPerSecond,
  TTL_RPC_QUEUE_TIMEOUT_MS: limiterFields.queueTimeoutMs,
  TTL_RPC_EXECUTION_QUEUE_TIMEOUT_MS: limiterFields.executionQueueTimeoutMs,
  TTL_RPC_READ_RETRIES: limiterFields.readRetries,
  TTL_WARNING_LEDGERS: z.coerce.bigint().min(1n).default(259_200n),
  TTL_RENEWAL_LEDGERS: z.coerce.bigint().min(1n).default(172_800n),
  TTL_CRITICAL_LEDGERS: z.coerce.bigint().min(2n).default(86_400n),
  TTL_EMERGENCY_LEDGERS: z.coerce.bigint().min(1n).default(1n),
  TTL_EXECUTION_ENABLED: booleanString,
  TTL_SUBMIT_ENABLED: booleanString,
  TTL_ALLOW_TESTNET_EXECUTION: booleanString,
  TTL_ALLOW_MAINNET_EXECUTION: booleanString,
  TTL_ALLOW_MAINNET_LOCAL_SECRET: booleanString,
  TTL_AUTOMATION_ENABLED: booleanString,
  TTL_AUTOMATION_INTERVAL_MS: z.coerce.number().int().min(1_000).default(60_000),
  TTL_POLICY_RETRY_MS: z.coerce.number().int().min(1_000).default(60_000),
  TTL_OPERATOR_TOKEN: optionalNonEmptyString,
  TTL_SIGNER_BACKEND: z.enum(["local-secret", "unix-socket"]).default("local-secret"),
  TTL_SIGNER_PUBLIC_KEY: optionalNonEmptyString,
  TTL_SIGNER_SOCKET_PATH: optionalNonEmptyString,
  TTL_SIGNER_TIMEOUT_MS: z.coerce.number().int().min(250).max(30_000).default(5_000),
  TTL_KEEPER_SECRET: optionalNonEmptyString,
  TTL_TARGET_LEDGERS: z.coerce.number().int().min(1).max(0xffff_ffff).default(2_592_000),
  TTL_MAX_KEYS_PER_TX: z.coerce.number().int().min(1).max(1_000).default(50),
  TTL_MAX_FOOTPRINT_BYTES: z.coerce.number().int().min(128).max(1_000_000).default(65_536),
  TTL_TX_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(600).default(120),
  TTL_CONFIRMATION_POLL_MS: z.coerce.number().int().min(250).max(10_000).default(800),
  TTL_POSTCONDITION_TOLERANCE_LEDGERS: z.coerce.bigint().min(0n).max(1_000n).default(20n),
  TTL_MIN_INCLUSION_FEE_STROOPS: z.coerce.bigint().min(100n).default(100n),
  TTL_INCLUSION_FEE_PERCENTILE: z.enum(FEE_PERCENTILES).or(z.literal("off")).default("p50"),
  TTL_INCLUSION_FEE_MULTIPLIER_BPS: z.coerce.bigint().min(10_000n).max(50_000n).default(12_000n),
  TTL_INCLUSION_FEE_FLAT_STROOPS: z.coerce.bigint().min(0n).default(0n),
  TTL_MAX_TRANSACTION_FEE_STROOPS: z.coerce.bigint().min(100n).default(10_000_000n),
  TTL_MIN_SIGNER_BALANCE_STROOPS: z.coerce.bigint().min(0n).default(50_000_000n),
  TTL_DAILY_SOFT_BUDGET_STROOPS: z.coerce.bigint().min(0n).default(50_000_000n),
  TTL_EMERGENCY_BUDGET_STROOPS: z.coerce.bigint().min(100n).default(100_000_000n),
  TTL_SUBMIT_RPC_TIMEOUT_MS: z.coerce.number().int().min(250).max(120_000).default(30_000),
  TTL_RESOLUTION_RPC_QUORUM: z.coerce.number().int().min(1).max(20).default(1),
  TTL_ALERT_COOLDOWN_MS: z.coerce.number().int().min(0).default(60_000),
  TTL_LOG_TELEGRAM_TOKEN: optionalNonEmptyString,
  TTL_LOG_TELEGRAM_CHAT_ID: optionalNonEmptyString,
  TTL_PORT: z.coerce.number().int().min(1).max(65_535).default(3_002),
  TTL_HOST: z.string().min(1).default("0.0.0.0"),
  TTL_LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
});

export function loadTtlConfig(environment: NodeJS.ProcessEnv = process.env): TtlAppConfig {
  const parsed = environmentSchema.parse(environment);
  if (
    (parsed.TTL_INVENTORY_SEED_FILE === undefined) !==
    (parsed.TTL_INVENTORY_SEED_SHA256 === undefined)
  ) {
    throw new Error(
      "TTL_INVENTORY_SEED_FILE and TTL_INVENTORY_SEED_SHA256 must be configured together",
    );
  }
  if (parsed.TTL_SUBMIT_ENABLED && !parsed.TTL_EXECUTION_ENABLED) {
    throw new Error("TTL submission requires TTL_EXECUTION_ENABLED=true");
  }
  if (
    parsed.TTL_EXECUTION_ENABLED &&
    parsed.LUCENT_ENV === "mainnet" &&
    !parsed.TTL_ALLOW_MAINNET_EXECUTION
  ) {
    throw new Error("mainnet TTL execution requires TTL_ALLOW_MAINNET_EXECUTION=true");
  }
  if (
    parsed.TTL_SUBMIT_ENABLED &&
    parsed.LUCENT_ENV === "testnet" &&
    !parsed.TTL_ALLOW_TESTNET_EXECUTION
  ) {
    throw new Error("testnet TTL submission requires TTL_ALLOW_TESTNET_EXECUTION=true");
  }
  if (!(parsed.TTL_WARNING_LEDGERS > parsed.TTL_RENEWAL_LEDGERS)) {
    throw new Error("TTL_WARNING_LEDGERS must be greater than TTL_RENEWAL_LEDGERS");
  }
  if (!(parsed.TTL_RENEWAL_LEDGERS > parsed.TTL_CRITICAL_LEDGERS)) {
    throw new Error("TTL_RENEWAL_LEDGERS must be greater than TTL_CRITICAL_LEDGERS");
  }
  if (!(parsed.TTL_CRITICAL_LEDGERS > parsed.TTL_EMERGENCY_LEDGERS)) {
    throw new Error("TTL_CRITICAL_LEDGERS must be greater than TTL_EMERGENCY_LEDGERS");
  }
  if (BigInt(parsed.TTL_TARGET_LEDGERS) <= parsed.TTL_WARNING_LEDGERS) {
    throw new Error("TTL_TARGET_LEDGERS must be greater than TTL_WARNING_LEDGERS");
  }
  if (
    parsed.LUCENT_ENV === "mainnet" &&
    parsed.TTL_KEEPER_SECRET &&
    !parsed.TTL_ALLOW_MAINNET_LOCAL_SECRET
  ) {
    throw new Error(
      "mainnet TTL_KEEPER_SECRET requires TTL_ALLOW_MAINNET_LOCAL_SECRET=true (relaxed signer rule; see bot/docs/mainnet-relaxed-rules.md)",
    );
  }
  let secretPublicKey: string | null = null;
  if (parsed.TTL_KEEPER_SECRET) {
    if (!StrKey.isValidEd25519SecretSeed(parsed.TTL_KEEPER_SECRET)) {
      throw new Error("TTL_KEEPER_SECRET must be a valid Stellar secret seed");
    }
    secretPublicKey = Keypair.fromSecret(parsed.TTL_KEEPER_SECRET).publicKey();
  }
  if (
    parsed.TTL_SIGNER_PUBLIC_KEY &&
    !StrKey.isValidEd25519PublicKey(parsed.TTL_SIGNER_PUBLIC_KEY)
  ) {
    throw new Error("TTL_SIGNER_PUBLIC_KEY must be a valid Stellar public key");
  }
  if (
    parsed.TTL_SIGNER_PUBLIC_KEY &&
    secretPublicKey &&
    parsed.TTL_SIGNER_PUBLIC_KEY !== secretPublicKey
  ) {
    throw new Error("TTL_KEEPER_SECRET does not match TTL_SIGNER_PUBLIC_KEY");
  }
  let signerPublicKey: string | null;
  let signerSocketPath: string | null = null;
  if (parsed.TTL_SIGNER_BACKEND === "local-secret") {
    if (parsed.TTL_SIGNER_SOCKET_PATH) {
      throw new Error("local-secret TTL signing cannot configure TTL_SIGNER_SOCKET_PATH");
    }
    signerPublicKey = parsed.TTL_SIGNER_PUBLIC_KEY ?? secretPublicKey;
  } else {
    if (parsed.TTL_KEEPER_SECRET) {
      throw new Error("unix-socket TTL signing forbids TTL_KEEPER_SECRET");
    }
    if (parsed.TTL_SIGNER_SOCKET_PATH && !isAbsolute(parsed.TTL_SIGNER_SOCKET_PATH)) {
      throw new Error("TTL_SIGNER_SOCKET_PATH must be absolute");
    }
    signerPublicKey = parsed.TTL_SIGNER_PUBLIC_KEY ?? null;
    signerSocketPath = parsed.TTL_SIGNER_SOCKET_PATH ?? null;
  }
  if (parsed.TTL_EXECUTION_ENABLED && !signerPublicKey) {
    throw new Error("TTL execution requires TTL_SIGNER_PUBLIC_KEY or TTL_KEEPER_SECRET");
  }
  if (
    parsed.TTL_SUBMIT_ENABLED &&
    parsed.TTL_SIGNER_BACKEND === "local-secret" &&
    !parsed.TTL_KEEPER_SECRET
  ) {
    throw new Error("local-secret TTL submission requires TTL_KEEPER_SECRET");
  }
  if (
    parsed.TTL_SUBMIT_ENABLED &&
    parsed.TTL_SIGNER_BACKEND === "unix-socket" &&
    (!signerPublicKey || !signerSocketPath)
  ) {
    throw new Error(
      "unix-socket TTL submission requires TTL_SIGNER_PUBLIC_KEY and TTL_SIGNER_SOCKET_PATH",
    );
  }
  if (parsed.TTL_AUTOMATION_ENABLED) {
    if (!parsed.TTL_EXECUTION_ENABLED || !parsed.TTL_SUBMIT_ENABLED) {
      throw new Error("TTL automation requires execution and submission to be enabled");
    }
    if (!parsed.TTL_OPERATOR_TOKEN || parsed.TTL_OPERATOR_TOKEN.length < 32) {
      throw new Error("TTL automation requires a TTL_OPERATOR_TOKEN of at least 32 characters");
    }
  }
  if (parsed.TTL_EMERGENCY_BUDGET_STROOPS < parsed.TTL_MAX_TRANSACTION_FEE_STROOPS) {
    throw new Error(
      "TTL_EMERGENCY_BUDGET_STROOPS must be at least TTL_MAX_TRANSACTION_FEE_STROOPS",
    );
  }
  if (Boolean(parsed.TTL_LOG_TELEGRAM_TOKEN) !== Boolean(parsed.TTL_LOG_TELEGRAM_CHAT_ID)) {
    throw new Error("TTL Telegram token and chat ID must be configured together");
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
  if (parsed.TTL_RESOLUTION_RPC_QUORUM > deployment.rpcUrls.length) {
    throw new Error("TTL_RESOLUTION_RPC_QUORUM cannot exceed the configured read RPC count");
  }

  return {
    runtime: {
      environment: parsed.LUCENT_ENV,
      deploymentFile: deployment.manifestPath,
      dataPath: resolve(parsed.TTL_DATA_PATH),
      inventorySeedFile: parsed.TTL_INVENTORY_SEED_FILE
        ? resolve(parsed.TTL_INVENTORY_SEED_FILE)
        : null,
      inventorySeedSha256: parsed.TTL_INVENTORY_SEED_SHA256 ?? null,
      auditIntervalMs: parsed.TTL_AUDIT_INTERVAL_MS,
      maxSnapshotAgeMs: parsed.TTL_MAX_SNAPSHOT_AGE_MS,
      eventPageSize: parsed.TTL_EVENT_PAGE_SIZE,
      eventReplayMaxPages: parsed.TTL_EVENT_REPLAY_MAX_PAGES,
      maxInventoryProofAgeLedgers: parsed.TTL_MAX_INVENTORY_PROOF_AGE_LEDGERS,
      maxPersistentTroveIds: parsed.TTL_MAX_PERSISTENT_TROVE_IDS,
      rpcBatchSize: parsed.TTL_RPC_BATCH_SIZE,
      rpcTimeoutMs: parsed.TTL_RPC_TIMEOUT_MS,
      rpcFailureThreshold: parsed.TTL_RPC_FAILURE_THRESHOLD,
      rpcCooldownMs: parsed.TTL_RPC_COOLDOWN_MS,
      rpcLimiter: resolveRpcLimiterConfig({
        maxConcurrency: parsed.TTL_RPC_MAX_CONCURRENCY,
        requestsPerSecond: parsed.TTL_RPC_MAX_REQUESTS_PER_SECOND,
        queueTimeoutMs: parsed.TTL_RPC_QUEUE_TIMEOUT_MS,
        executionQueueTimeoutMs: parsed.TTL_RPC_EXECUTION_QUEUE_TIMEOUT_MS,
        readRetries: parsed.TTL_RPC_READ_RETRIES,
      }),
      executionEnabled: parsed.TTL_EXECUTION_ENABLED,
      submitEnabled: parsed.TTL_SUBMIT_ENABLED,
      allowTestnetExecution: parsed.TTL_ALLOW_TESTNET_EXECUTION,
      automationEnabled: parsed.TTL_AUTOMATION_ENABLED,
      automationIntervalMs: parsed.TTL_AUTOMATION_INTERVAL_MS,
      policyRetryMs: parsed.TTL_POLICY_RETRY_MS,
      operatorToken: parsed.TTL_OPERATOR_TOKEN ?? null,
      signerBackend: parsed.TTL_SIGNER_BACKEND,
      signerPublicKey: signerPublicKey ?? null,
      signerSocketPath,
      signerTimeoutMs: parsed.TTL_SIGNER_TIMEOUT_MS,
      keeperSecret: parsed.TTL_KEEPER_SECRET ?? null,
      targetLedgers: parsed.TTL_TARGET_LEDGERS,
      maxKeysPerTransaction: parsed.TTL_MAX_KEYS_PER_TX,
      maxFootprintBytes: parsed.TTL_MAX_FOOTPRINT_BYTES,
      transactionTimeoutSeconds: parsed.TTL_TX_TIMEOUT_SECONDS,
      confirmationPollMs: parsed.TTL_CONFIRMATION_POLL_MS,
      postconditionToleranceLedgers: parsed.TTL_POSTCONDITION_TOLERANCE_LEDGERS,
      minimumInclusionFeeStroops: parsed.TTL_MIN_INCLUSION_FEE_STROOPS,
      inclusionFeePercentile:
        parsed.TTL_INCLUSION_FEE_PERCENTILE === "off" ? null : parsed.TTL_INCLUSION_FEE_PERCENTILE,
      inclusionFeeMultiplierBps: parsed.TTL_INCLUSION_FEE_MULTIPLIER_BPS,
      inclusionFeeFlatStroops: parsed.TTL_INCLUSION_FEE_FLAT_STROOPS,
      maximumTransactionFeeStroops: parsed.TTL_MAX_TRANSACTION_FEE_STROOPS,
      minimumSignerBalanceStroops: parsed.TTL_MIN_SIGNER_BALANCE_STROOPS,
      dailySoftBudgetStroops: parsed.TTL_DAILY_SOFT_BUDGET_STROOPS,
      emergencyBudgetStroops: parsed.TTL_EMERGENCY_BUDGET_STROOPS,
      emergencyLedgers: parsed.TTL_EMERGENCY_LEDGERS,
      submitRpcTimeoutMs: parsed.TTL_SUBMIT_RPC_TIMEOUT_MS,
      resolutionRpcQuorum: parsed.TTL_RESOLUTION_RPC_QUORUM,
      alertCooldownMs: parsed.TTL_ALERT_COOLDOWN_MS,
      logTelegramToken: parsed.TTL_LOG_TELEGRAM_TOKEN ?? null,
      logTelegramChatId: parsed.TTL_LOG_TELEGRAM_CHAT_ID ?? null,
      port: parsed.TTL_PORT,
      host: parsed.TTL_HOST,
      logLevel: parsed.TTL_LOG_LEVEL,
      rpcHeaders: parseHeaders(parsed.LUCENT_RPC_HEADERS_FILE, "LUCENT_RPC_HEADERS_FILE"),
      submitRpcHeaders: parseHeaders(
        parsed.LUCENT_SUBMIT_RPC_HEADERS_FILE,
        "LUCENT_SUBMIT_RPC_HEADERS_FILE",
      ),
      thresholds: {
        warningLedgers: parsed.TTL_WARNING_LEDGERS,
        renewalLedgers: parsed.TTL_RENEWAL_LEDGERS,
        criticalLedgers: parsed.TTL_CRITICAL_LEDGERS,
      },
    },
    deployment,
  };
}
