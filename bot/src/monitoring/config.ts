import { resolve } from "node:path";

import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

import { loadDeploymentManifest } from "../shared/config/deployment-loader.js";
import { parseHeaders } from "../shared/config/environment.js";
import type { MonitoringConfig } from "./types.js";

const endpoint = z
  .string()
  .url()
  .refine(
    (value) => ["http:", "https:"].includes(new URL(value).protocol),
    "HTTP(S) endpoint required",
  );
const nonEmpty = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.string().min(1).optional(),
);
const integer = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);
const schema = z.object({
  LUCENT_ENV: z.enum(["local", "testnet", "mainnet"]).default("testnet"),
  LUCENT_DEPLOYMENT_FILE: z.string().min(1).default("./config/testnet-xlm.json"),
  LUCENT_RPC_URLS: z.string().optional(),
  LUCENT_HORIZON_URL: nonEmpty,
  LUCENT_NETWORK_PASSPHRASE: nonEmpty,
  LUCENT_RPC_HEADERS_FILE: nonEmpty,
  VIEWER_PUBLIC_KEY: z
    .string()
    .refine(StrKey.isValidEd25519PublicKey, "A public simulation account is required"),
  MONITOR_GRAPHQL_URL: nonEmpty,
  MONITOR_INDEXER_FINGERPRINT: nonEmpty,
  MONITOR_BOTS_JSON: z
    .string()
    .default(
      '[{"name":"liquidation","kind":"liquidation","url":"http://127.0.0.1:3000","maxAgeMs":600000},{"name":"redemption","kind":"redemption","url":"http://127.0.0.1:3001","maxAgeMs":300000},{"name":"ttl","kind":"ttl","url":"http://127.0.0.1:3002","maxAgeMs":7200000}]',
    ),
  MONITOR_WATCHED_ACCOUNTS: z.string().default(""),
  MONITOR_DATA_PATH: z.string().min(1).default("./data/internal-monitoring.sqlite"),
  MONITOR_HOST: z.enum(["127.0.0.1", "::1", "0.0.0.0"]).default("127.0.0.1"),
  MONITOR_PORT: integer(1, 65535, 3003),
  MONITOR_POLL_INTERVAL_MS: integer(1000, 3600000, 30000),
  MONITOR_REQUEST_TIMEOUT_MS: integer(250, 120000, 10000),
  MONITOR_MAX_LEDGER_AGE_SECONDS: integer(10, 3600, 60),
  MONITOR_MAX_RPC_LAG_LEDGERS: integer(0, 10000, 5),
  MONITOR_MAX_INDEXER_LAG_LEDGERS: integer(0, 100000, 20),
  MONITOR_MAX_OBSERVATION_AGE_MS: integer(1000, 86400000, 300000),
  MONITOR_ORACLE_WARNING_AGE_SECONDS: integer(1, 86400, 120),
  MONITOR_ORACLE_SOURCE_WARNING_BPS: integer(1, 10000, 8000),
  MONITOR_DEBT_CAP_WARNING_BPS: integer(1, 10000, 9000),
  MONITOR_MINIMUM_SP_COVERAGE_BPS: integer(0, 10000, 1000),
  MONITOR_PAGE_SIZE: integer(1, 200, 100),
  MONITOR_MAX_PAGES: integer(1, 100, 10),
  MONITOR_EVENT_START_LEDGER: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(1).max(0x7fffffff).optional(),
  ),
  MONITOR_WARNING_DWELL_MS: integer(0, 3600000, 30000),
  MONITOR_RECOVERY_DWELL_MS: integer(0, 3600000, 60000),
  MONITOR_REMINDER_MS: integer(60000, 604800000, 3600000),
  MONITOR_TELEGRAM_TOKEN: nonEmpty,
  MONITOR_TELEGRAM_CHAT_ID: nonEmpty,
  MONITOR_TELEGRAM_TOPIC_ID: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().positive().optional(),
  ),
});

export function loadMonitoringConfig(env: NodeJS.ProcessEnv = process.env): MonitoringConfig {
  const value = schema.parse(env);
  if (Boolean(value.MONITOR_TELEGRAM_TOKEN) !== Boolean(value.MONITOR_TELEGRAM_CHAT_ID))
    throw new Error("MONITOR_TELEGRAM_TOKEN and MONITOR_TELEGRAM_CHAT_ID must be set together");
  if (value.MONITOR_TELEGRAM_TOPIC_ID && !value.MONITOR_TELEGRAM_TOKEN)
    throw new Error("Telegram topic requires a destination");
  if (value.MONITOR_TELEGRAM_CHAT_ID && !/^-?\d+$/.test(value.MONITOR_TELEGRAM_CHAT_ID))
    throw new Error("Telegram chat ID must be numeric");
  const bots = z
    .array(
      z.object({
        name: z.string().regex(/^[a-zA-Z0-9_-]+$/),
        kind: z.enum(["liquidation", "redemption", "ttl"]),
        url: endpoint,
        maxAgeMs: z.number().int().min(1000).max(86400000),
      }),
    )
    .max(30)
    .parse(JSON.parse(value.MONITOR_BOTS_JSON));
  if (new Set(bots.map((bot) => bot.name)).size !== bots.length)
    throw new Error("Monitor bot names must be unique");
  const watchedAccounts = [
    ...new Set(
      value.MONITOR_WATCHED_ACCOUNTS.split(",")
        .map((account) => account.trim())
        .filter(Boolean),
    ),
  ];
  if (
    watchedAccounts.length > 30 ||
    watchedAccounts.some((account) => !StrKey.isValidEd25519PublicKey(account))
  )
    throw new Error("MONITOR_WATCHED_ACCOUNTS requires at most 30 public Stellar accounts");
  const deployment = loadDeploymentManifest(value.LUCENT_DEPLOYMENT_FILE, {
    environment: value.LUCENT_ENV,
    rpcUrls: (value.LUCENT_RPC_URLS ?? "")
      .split(",")
      .map((url) => url.trim())
      .filter(Boolean),
    submitRpcUrl: null,
    networkPassphrase: value.LUCENT_NETWORK_PASSPHRASE ?? null,
    horizonUrl: value.LUCENT_HORIZON_URL ?? null,
  });
  if (value.MONITOR_GRAPHQL_URL) endpoint.parse(value.MONITOR_GRAPHQL_URL);
  if (
    value.MONITOR_INDEXER_FINGERPRINT &&
    !/^[a-f0-9]{64}$/.test(value.MONITOR_INDEXER_FINGERPRINT)
  )
    throw new Error("Indexer fingerprint must be a lowercase SHA-256 digest");
  return {
    deployment,
    viewerPublicKey: value.VIEWER_PUBLIC_KEY,
    rpcHeaders: parseHeaders(value.LUCENT_RPC_HEADERS_FILE, "LUCENT_RPC_HEADERS_FILE"),
    graphqlUrl: value.MONITOR_GRAPHQL_URL ?? null,
    indexerFingerprint: value.MONITOR_INDEXER_FINGERPRINT ?? null,
    bots,
    watchedAccounts,
    dataPath: resolve(value.MONITOR_DATA_PATH),
    host: value.MONITOR_HOST,
    port: value.MONITOR_PORT,
    pollIntervalMs: value.MONITOR_POLL_INTERVAL_MS,
    requestTimeoutMs: value.MONITOR_REQUEST_TIMEOUT_MS,
    maxLedgerAgeSeconds: value.MONITOR_MAX_LEDGER_AGE_SECONDS,
    maxRpcLagLedgers: value.MONITOR_MAX_RPC_LAG_LEDGERS,
    maxIndexerLagLedgers: value.MONITOR_MAX_INDEXER_LAG_LEDGERS,
    maxObservationAgeMs: value.MONITOR_MAX_OBSERVATION_AGE_MS,
    oracleWarningAgeSeconds: value.MONITOR_ORACLE_WARNING_AGE_SECONDS,
    oracleSourceWarningBps: value.MONITOR_ORACLE_SOURCE_WARNING_BPS,
    debtCapWarningBps: value.MONITOR_DEBT_CAP_WARNING_BPS,
    minimumSpCoverageBps: value.MONITOR_MINIMUM_SP_COVERAGE_BPS,
    pageSize: value.MONITOR_PAGE_SIZE,
    maxPages: value.MONITOR_MAX_PAGES,
    eventStartLedger: value.MONITOR_EVENT_START_LEDGER ?? null,
    warningDwellMs: value.MONITOR_WARNING_DWELL_MS,
    recoveryDwellMs: value.MONITOR_RECOVERY_DWELL_MS,
    reminderMs: value.MONITOR_REMINDER_MS,
    telegram:
      value.MONITOR_TELEGRAM_TOKEN && value.MONITOR_TELEGRAM_CHAT_ID
        ? {
            token: value.MONITOR_TELEGRAM_TOKEN,
            chatId: value.MONITOR_TELEGRAM_CHAT_ID,
            topicId: value.MONITOR_TELEGRAM_TOPIC_ID ?? null,
          }
        : null,
  };
}
