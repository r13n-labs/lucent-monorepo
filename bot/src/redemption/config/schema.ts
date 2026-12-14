import { isAbsolute, resolve } from "node:path";

import { Asset, Keypair, StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

import { loadDeploymentManifest } from "../../shared/config/deployment-loader.js";
import type { NormalizedDeployment } from "../../shared/config/deployment-types.js";
import {
  booleanString,
  optionalNonEmptyString,
  parseHeaders,
} from "../../shared/config/environment.js";
import {
  type RpcLimiterConfig,
  resolveRpcLimiterConfig,
  rpcLimiterFields,
} from "../../shared/config/rpc-limiter.js";
import { FEE_PERCENTILES, type FeePercentile } from "../../shared/domain/transaction-policy.js";
import {
  type LensConfig,
  lensEnvironmentFields,
  resolveLensConfig,
} from "../../shared/stellar/lens/lens-config.js";
import { RATE_SCALE } from "../domain/routing.js";

const trueBooleanString = z
  .enum(["true", "false"])
  .default("true")
  .transform((value) => value === "true");

// The redemption snapshot is about 17 requests; this share refreshes it within a ledger or so.
const limiterFields = rpcLimiterFields({ maxConcurrency: 4, requestsPerSecond: 3 });

const schema = z.object({
  LUCENT_ENV: z.enum(["local", "testnet", "mainnet"]).default("local"),
  LUCENT_DEPLOYMENT_FILE: z.string().min(1),
  LUCENT_RPC_URLS: z.string().optional(),
  LUCENT_SUBMIT_RPC_URL: z.string().url().optional(),
  LUCENT_HORIZON_URL: z.string().url().optional(),
  LUCENT_NETWORK_PASSPHRASE: z.string().min(1).optional(),
  LUCENT_RPC_HEADERS_FILE: z.string().min(1).optional(),
  LUCENT_SUBMIT_RPC_HEADERS_FILE: z.string().min(1).optional(),
  REDEMPTION_RPC_TIMEOUT_MS: z.coerce.number().int().min(250).max(120_000).default(10_000),
  REDEMPTION_RPC_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(10).default(2),
  REDEMPTION_RPC_COOLDOWN_MS: z.coerce.number().int().min(0).max(300_000).default(30_000),
  // Pacing of this keeper's requests to the RPC; see README "RPC request limiter". The three
  // keepers share one provider plan, so their requests-per-second values must sum to less than it.
  REDEMPTION_RPC_MAX_CONCURRENCY: limiterFields.maxConcurrency,
  REDEMPTION_RPC_MAX_REQUESTS_PER_SECOND: limiterFields.requestsPerSecond,
  REDEMPTION_RPC_QUEUE_TIMEOUT_MS: limiterFields.queueTimeoutMs,
  REDEMPTION_RPC_EXECUTION_QUEUE_TIMEOUT_MS: limiterFields.executionQueueTimeoutMs,
  REDEMPTION_RPC_READ_RETRIES: limiterFields.readRetries,
  REDEMPTION_RESOLUTION_RPC_QUORUM: z.coerce.number().int().min(1).max(10).default(1),
  REDEMPTION_SUBMIT_RPC_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  REDEMPTION_VIEWER_PUBLIC_KEY: optionalNonEmptyString,
  VIEWER_PUBLIC_KEY: optionalNonEmptyString,
  REDEMPTION_REDEEMER_SECRET: optionalNonEmptyString,
  REDEMPTION_SIGNER_BACKEND: z.enum(["local-secret", "unix-socket"]).default("local-secret"),
  REDEMPTION_SIGNER_PUBLIC_KEY: optionalNonEmptyString,
  REDEMPTION_SIGNER_SOCKET_PATH: optionalNonEmptyString,
  REDEMPTION_SIGNER_TIMEOUT_MS: z.coerce.number().int().min(250).max(30_000).default(5_000),
  REDEMPTION_EXECUTION_ENABLED: booleanString,
  REDEMPTION_SUBMIT_ENABLED: booleanString,
  REDEMPTION_ALLOW_TESTNET_EXECUTION: booleanString,
  REDEMPTION_ALLOW_MAINNET_EXECUTION: booleanString,
  REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET: booleanString,
  REDEMPTION_AUTOMATION_ENABLED: booleanString,
  REDEMPTION_FUNDING_MODE: z.enum(["prefunded", "aquarius"]).default("prefunded"),
  REDEMPTION_CYCLE_EXECUTION_ENABLED: booleanString,
  REDEMPTION_REQUIRE_APPROVAL: trueBooleanString,
  REDEMPTION_OPERATOR_TOKEN: optionalNonEmptyString,
  REDEMPTION_AMOUNT_BASE_UNITS: z.coerce.bigint().min(1n).default(10_000_000n),
  REDEMPTION_MAX_FEE_BPS: z.coerce.bigint().min(0n).max(10_000n).default(500n),
  REDEMPTION_DATA_PATH: z.string().min(1).default("./data/lucent-redemption.sqlite"),
  // Unset: 5 s when execution is enabled, 30 s when the keeper only quotes (see pollIntervalMs).
  REDEMPTION_POLL_INTERVAL_MS: z.coerce.number().int().min(1_000).optional(),
  // Unset: 15 s, or two poll intervals when that is longer (monitor-only default of 60 s). Set
  // without a poll interval: the poll interval is chosen to fit it (see loadRedemptionConfig).
  REDEMPTION_MAX_SNAPSHOT_AGE_MS: z.coerce.number().int().min(2_000).optional(),
  // getHealth probe of the read and submit RPCs and the signer/recovery checks. Execution
  // re-probes the RPCs itself right before it signs or resolves, so this only feeds gauges/alerts.
  REDEMPTION_DEPENDENCY_POLL_INTERVAL_MS: z.coerce.number().int().min(5_000).default(30_000),
  REDEMPTION_PORT: z.coerce.number().int().min(1).max(65_535).default(3_001),
  REDEMPTION_HOST: z.string().min(1).default("127.0.0.1"),
  REDEMPTION_LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  REDEMPTION_TX_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(600).default(120),
  REDEMPTION_AUTH_LEDGER_TTL: z.coerce.number().int().min(10).max(1_000).default(100),
  REDEMPTION_CONFIRMATION_POLL_MS: z.coerce.number().int().min(250).max(10_000).default(800),
  REDEMPTION_MIN_SIGNER_BALANCE_STROOPS: z.coerce.bigint().min(0n).default(50_000_000n),
  REDEMPTION_MIN_INCLUSION_FEE_STROOPS: z.coerce.bigint().min(100n).default(100n),
  REDEMPTION_INCLUSION_FEE_PERCENTILE: z.enum(FEE_PERCENTILES).or(z.literal("off")).default("p50"),
  REDEMPTION_INCLUSION_FEE_MULTIPLIER_BPS: z.coerce
    .bigint()
    .min(10_000n)
    .max(50_000n)
    .default(12_000n),
  REDEMPTION_INCLUSION_FEE_FLAT_STROOPS: z.coerce.bigint().min(0n).default(0n),
  REDEMPTION_MAX_TRANSACTION_FEE_STROOPS: z.coerce.bigint().min(100n).default(10_000_000n),
  REDEMPTION_INVENTORY_COST_BPS: z.coerce.bigint().min(0n).max(20_000n).default(10_000n),
  REDEMPTION_MIN_PROFIT_BASE_UNITS: z.coerce.bigint().min(0n).default(0n),
  REDEMPTION_MIN_COLLATERAL_OUTPUT_BASE_UNITS: z.coerce.bigint().min(1n).default(1n),
  REDEMPTION_MIN_STARUSD_RESERVE_BASE_UNITS: z.coerce.bigint().min(0n).default(0n),
  REDEMPTION_COOLDOWN_MS: z.coerce.number().int().min(0).default(300_000),
  REDEMPTION_POLICY_RETRY_MS: z.coerce.number().int().min(1_000).default(60_000),
  REDEMPTION_APPROVAL_TTL_MS: z.coerce.number().int().min(1_000).default(300_000),
  REDEMPTION_ALERT_COOLDOWN_MS: z.coerce.number().int().min(0).default(60_000),
  REDEMPTION_LOG_TELEGRAM_TOKEN: optionalNonEmptyString,
  REDEMPTION_LOG_TELEGRAM_CHAT_ID: optionalNonEmptyString,
  ...lensEnvironmentFields,
  REDEMPTION_AQUARIUS_API_URL: optionalNonEmptyString,
  REDEMPTION_AQUARIUS_ROUTER_ID: optionalNonEmptyString,
  REDEMPTION_AQUARIUS_ROUTER_WASM_SHA256: optionalNonEmptyString,
  REDEMPTION_SETTLEMENT_ASSET_CODE: optionalNonEmptyString,
  REDEMPTION_SETTLEMENT_ASSET_ISSUER: optionalNonEmptyString,
  REDEMPTION_SETTLEMENT_ASSET_SAC: optionalNonEmptyString,
  REDEMPTION_AQUARIUS_BUY_POOL_ID: optionalNonEmptyString,
  REDEMPTION_AQUARIUS_BUY_POOL_HASH: optionalNonEmptyString,
  REDEMPTION_AQUARIUS_POOL_WASM_SHA256_ALLOWLIST: optionalNonEmptyString,
  REDEMPTION_AQUARIUS_SELL_POOL_ALLOWLIST: optionalNonEmptyString,
  REDEMPTION_SIZING_MODE: z.enum(["fixed", "automatic"]).default("fixed"),
  REDEMPTION_SIZING_MIN_BASE_UNITS: z.coerce.bigint().positive().optional(),
  REDEMPTION_SIZING_MAX_BASE_UNITS: z.coerce.bigint().positive().optional(),
  REDEMPTION_CYCLE_MAX_SETTLEMENT_INPUT: z.coerce.bigint().positive().optional(),
  REDEMPTION_CYCLE_DAILY_SPEND_LIMIT: z.coerce.bigint().positive().optional(),
  REDEMPTION_SIZING_MAX_CANDIDATES: z.coerce.number().int().min(2).max(16).default(6),
  REDEMPTION_SIZING_MAX_BUY_QUOTES: z.coerce.number().int().min(2).max(12).default(6),
  REDEMPTION_SIZING_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  REDEMPTION_CYCLE_MIN_PROFIT_BPS: z.coerce.bigint().min(1n).max(10000n).default(50n),
  REDEMPTION_CYCLE_MAX_PRICE_IMPACT_BPS: z.coerce.bigint().min(0n).max(2000n).default(100n),
  REDEMPTION_CYCLE_MAX_EXCESS_STARUSD_BPS: z.coerce.bigint().min(0n).max(2000n).default(200n),
  REDEMPTION_CYCLE_BUY_BUFFER_BPS: z.coerce.bigint().min(0n).max(5_000n).default(200n),
  REDEMPTION_CYCLE_BUY_SLIPPAGE_BPS: z.coerce.bigint().min(0n).max(2_000n).default(100n),
  REDEMPTION_CYCLE_SELL_SLIPPAGE_BPS: z.coerce.bigint().min(0n).max(2_000n).default(100n),
  REDEMPTION_CYCLE_MIN_PROFIT_BASE_UNITS: z.coerce.bigint().min(0n).default(0n),
  REDEMPTION_CYCLE_MIN_SETTLEMENT_RESERVE_BASE_UNITS: z.coerce.bigint().min(0n).default(0n),
  REDEMPTION_CYCLE_MAX_ROUTE_HOPS: z.coerce.number().int().min(1).max(4).default(4),
  REDEMPTION_CYCLE_QUOTE_TTL_MS: z.coerce.number().int().min(1_000).max(60_000).default(30_000),
});

export type AutomaticSizingConfig = {
  minimumAmount: bigint;
  maximumAmount: bigint;
  maximumSettlementInput: bigint;
  dailySpendLimit: bigint;
  maximumCandidates: number;
  maximumBuyQuotes: number;
  timeoutMs: number;
  minimumProfitBps: bigint;
  maximumPriceImpactBps: bigint;
  maximumExcessStarUsdBps: bigint;
};

export type AquariusCycleConfig = {
  sizing?: AutomaticSizingConfig;

  apiUrl: string;
  routerId: string;
  routerWasmSha256: string;
  settlementAssetCode: string;
  settlementAssetIssuer: string;
  settlementAssetSac: string;
  buyPoolId: string;
  buyPoolHash: string;
  poolWasmSha256Allowlist: readonly string[];
  sellPoolAllowlist: readonly string[];
  buyBufferBps: bigint;
  buySlippageBps: bigint;
  sellSlippageBps: bigint;
  minimumProfitBaseUnits: bigint;
  minimumSettlementReserveBaseUnits: bigint;
  maximumRouteHops: number;
  quoteTtlMs: number;
};

export type RedemptionRuntimeConfig = {
  environment: "local" | "testnet" | "mainnet";
  viewerPublicKey: string;
  executionEnabled: boolean;
  submitEnabled: boolean;
  allowTestnetExecution: boolean;
  automationEnabled: boolean;
  fundingMode: "prefunded" | "aquarius";
  cycleExecutionEnabled: boolean;
  aquarius: AquariusCycleConfig | null;
  requireApproval: boolean;
  operatorToken: string | null;
  signerBackend: "local-secret" | "unix-socket";
  signerPublicKey: string | null;
  signerSocketPath: string | null;
  signerTimeoutMs: number;
  redeemerSecret: string | null;
  amount: bigint;
  maximumFee: bigint;
  maximumFeeBps: bigint;
  dataPath: string;
  pollIntervalMs: number;
  maxSnapshotAgeMs: number;
  dependencyPollIntervalMs: number;
  port: number;
  host: string;
  logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
  transactionTimeoutSeconds: number;
  authLedgerTtl: number;
  confirmationPollMs: number;
  minimumSignerBalanceStroops: bigint;
  minimumInclusionFeeStroops: bigint;
  inclusionFeePercentile: FeePercentile | null;
  inclusionFeeMultiplierBps: bigint;
  inclusionFeeFlatStroops: bigint;
  maximumTransactionFeeStroops: bigint;
  inventoryCostBps: bigint;
  minimumProfitBaseUnits: bigint;
  minimumCollateralOutputBaseUnits: bigint;
  minimumStarUsdReserveBaseUnits: bigint;
  cooldownMs: number;
  policyRetryMs: number;
  approvalTtlMs: number;
  alertCooldownMs: number;
  logTelegramToken: string | null;
  logTelegramChatId: string | null;
  /** The optional lens contract for monitoring reads; null leaves every read individual. */
  lens: LensConfig | null;
  rpcHeaders: Record<string, string>;
  submitRpcHeaders: Record<string, string>;
  rpcTimeoutMs: number;
  rpcFailureThreshold: number;
  rpcCooldownMs: number;
  /** Pacing of requests to the RPC endpoint (concurrency, rate, queue deadlines, read retries). */
  rpcLimiter: RpcLimiterConfig;
  resolutionRpcQuorum: number;
  submitRpcTimeoutMs: number;
};

export type RedemptionAppConfig = {
  runtime: RedemptionRuntimeConfig;
  deployment: NormalizedDeployment;
};

export function loadRedemptionConfig(
  environment: NodeJS.ProcessEnv = process.env,
): RedemptionAppConfig {
  const parsed = schema.parse(environment);
  if (
    parsed.REDEMPTION_REDEEMER_SECRET &&
    !StrKey.isValidEd25519SecretSeed(parsed.REDEMPTION_REDEEMER_SECRET)
  ) {
    throw new Error("REDEMPTION_REDEEMER_SECRET must be a valid Stellar secret seed");
  }
  if (
    parsed.REDEMPTION_SIGNER_PUBLIC_KEY &&
    !StrKey.isValidEd25519PublicKey(parsed.REDEMPTION_SIGNER_PUBLIC_KEY)
  ) {
    throw new Error("REDEMPTION_SIGNER_PUBLIC_KEY must be a valid Stellar public key");
  }
  if (
    parsed.LUCENT_ENV === "mainnet" &&
    parsed.REDEMPTION_REDEEMER_SECRET &&
    !parsed.REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET
  ) {
    throw new Error(
      "mainnet REDEMPTION_REDEEMER_SECRET requires REDEMPTION_ALLOW_MAINNET_LOCAL_SECRET=true (relaxed signer rule; see bot/docs/mainnet-relaxed-rules.md)",
    );
  }
  const localSignerPublicKey = parsed.REDEMPTION_REDEEMER_SECRET
    ? Keypair.fromSecret(parsed.REDEMPTION_REDEEMER_SECRET).publicKey()
    : null;
  let signerPublicKey: string | null;
  let signerSocketPath: string | null = null;
  if (parsed.REDEMPTION_SIGNER_BACKEND === "local-secret") {
    if (
      localSignerPublicKey &&
      parsed.REDEMPTION_SIGNER_PUBLIC_KEY &&
      localSignerPublicKey !== parsed.REDEMPTION_SIGNER_PUBLIC_KEY
    ) {
      throw new Error("REDEMPTION_SIGNER_PUBLIC_KEY does not match REDEMPTION_REDEEMER_SECRET");
    }
    if (parsed.REDEMPTION_SIGNER_SOCKET_PATH) {
      throw new Error("local-secret signing cannot configure REDEMPTION_SIGNER_SOCKET_PATH");
    }
    signerPublicKey = localSignerPublicKey ?? parsed.REDEMPTION_SIGNER_PUBLIC_KEY ?? null;
  } else {
    if (parsed.REDEMPTION_REDEEMER_SECRET) {
      throw new Error("unix-socket signing forbids REDEMPTION_REDEEMER_SECRET");
    }
    if (parsed.REDEMPTION_SIGNER_SOCKET_PATH && !isAbsolute(parsed.REDEMPTION_SIGNER_SOCKET_PATH)) {
      throw new Error("REDEMPTION_SIGNER_SOCKET_PATH must be absolute");
    }
    signerPublicKey = parsed.REDEMPTION_SIGNER_PUBLIC_KEY ?? null;
    signerSocketPath = parsed.REDEMPTION_SIGNER_SOCKET_PATH ?? null;
  }
  if (parsed.REDEMPTION_EXECUTION_ENABLED) {
    if (parsed.REDEMPTION_SIGNER_BACKEND === "local-secret" && !localSignerPublicKey) {
      throw new Error("REDEMPTION_REDEEMER_SECRET is required for local-secret execution");
    }
    if (
      parsed.REDEMPTION_SIGNER_BACKEND === "unix-socket" &&
      (!signerPublicKey || !signerSocketPath)
    ) {
      throw new Error(
        "unix-socket execution requires REDEMPTION_SIGNER_PUBLIC_KEY and REDEMPTION_SIGNER_SOCKET_PATH",
      );
    }
    if (parsed.LUCENT_ENV === "mainnet") {
      if (!parsed.REDEMPTION_ALLOW_MAINNET_EXECUTION) {
        throw new Error(
          "mainnet redemption execution requires REDEMPTION_ALLOW_MAINNET_EXECUTION=true",
        );
      }
      // The atomic/Aquarius paths stay testnet-only: no reviewed Aquarius deployment exists for mainnet.
      if (
        parsed.REDEMPTION_FUNDING_MODE !== "prefunded" ||
        parsed.REDEMPTION_CYCLE_EXECUTION_ENABLED
      ) {
        throw new Error(
          "mainnet redemption execution supports only REDEMPTION_FUNDING_MODE=prefunded",
        );
      }
    }
    if (parsed.LUCENT_ENV === "testnet" && !parsed.REDEMPTION_ALLOW_TESTNET_EXECUTION) {
      throw new Error(
        "testnet redemption execution requires REDEMPTION_ALLOW_TESTNET_EXECUTION=true",
      );
    }
  }
  if (parsed.REDEMPTION_SUBMIT_ENABLED && !parsed.REDEMPTION_EXECUTION_ENABLED) {
    throw new Error("REDEMPTION_SUBMIT_ENABLED requires REDEMPTION_EXECUTION_ENABLED=true");
  }
  if (parsed.REDEMPTION_AUTOMATION_ENABLED) {
    if (!parsed.REDEMPTION_EXECUTION_ENABLED || !parsed.REDEMPTION_SUBMIT_ENABLED) {
      throw new Error(
        "REDEMPTION_AUTOMATION_ENABLED requires execution and submission to be enabled",
      );
    }
    if (!parsed.REDEMPTION_OPERATOR_TOKEN || parsed.REDEMPTION_OPERATOR_TOKEN.length < 32) {
      throw new Error(
        "redemption automation requires a REDEMPTION_OPERATOR_TOKEN of at least 32 characters",
      );
    }
  }
  if (parsed.REDEMPTION_CYCLE_EXECUTION_ENABLED) {
    if (parsed.REDEMPTION_FUNDING_MODE !== "aquarius") {
      throw new Error("REDEMPTION_CYCLE_EXECUTION_ENABLED requires Aquarius funding mode");
    }
    if (!parsed.REDEMPTION_EXECUTION_ENABLED || !parsed.REDEMPTION_SUBMIT_ENABLED) {
      throw new Error(
        "REDEMPTION_CYCLE_EXECUTION_ENABLED requires redemption execution and submission",
      );
    }
  }
  if (
    parsed.REDEMPTION_AUTOMATION_ENABLED &&
    parsed.REDEMPTION_FUNDING_MODE === "aquarius" &&
    !parsed.REDEMPTION_CYCLE_EXECUTION_ENABLED
  ) {
    throw new Error("Aquarius automation requires REDEMPTION_CYCLE_EXECUTION_ENABLED=true");
  }
  if (
    parsed.REDEMPTION_SIZING_MODE === "automatic" &&
    parsed.REDEMPTION_FUNDING_MODE !== "aquarius"
  ) {
    throw new Error("automatic sizing requires Aquarius cycle funding");
  }
  let sizing: AutomaticSizingConfig | undefined;
  if (parsed.REDEMPTION_SIZING_MODE === "automatic") {
    const minimumAmount = parsed.REDEMPTION_SIZING_MIN_BASE_UNITS;
    const maximumAmount = parsed.REDEMPTION_SIZING_MAX_BASE_UNITS;
    const maximumSettlementInput = parsed.REDEMPTION_CYCLE_MAX_SETTLEMENT_INPUT;
    const dailySpendLimit = parsed.REDEMPTION_CYCLE_DAILY_SPEND_LIMIT;
    if (!minimumAmount || !maximumAmount || !maximumSettlementInput || !dailySpendLimit) {
      throw new Error(
        "automatic sizing requires explicit minimum/maximum amounts, maximum settlement input and daily spend limit",
      );
    }
    if (minimumAmount > maximumAmount || maximumSettlementInput > dailySpendLimit) {
      throw new Error("automatic sizing bounds are contradictory");
    }
    const maximumI128 = (1n << 127n) - 1n;
    if (
      [minimumAmount, maximumAmount, maximumSettlementInput, dailySpendLimit].some(
        (value) => value > maximumI128,
      )
    ) {
      throw new Error("automatic sizing amounts exceed token bounds");
    }
    sizing = {
      minimumAmount,
      maximumAmount,
      maximumSettlementInput,
      dailySpendLimit,
      maximumCandidates: parsed.REDEMPTION_SIZING_MAX_CANDIDATES,
      maximumBuyQuotes: parsed.REDEMPTION_SIZING_MAX_BUY_QUOTES,
      timeoutMs: parsed.REDEMPTION_SIZING_TIMEOUT_MS,
      minimumProfitBps: parsed.REDEMPTION_CYCLE_MIN_PROFIT_BPS,
      maximumPriceImpactBps: parsed.REDEMPTION_CYCLE_MAX_PRICE_IMPACT_BPS,
      maximumExcessStarUsdBps: parsed.REDEMPTION_CYCLE_MAX_EXCESS_STARUSD_BPS,
    };
  }
  const aquariusFields = {
    apiUrl: parsed.REDEMPTION_AQUARIUS_API_URL,
    routerId: parsed.REDEMPTION_AQUARIUS_ROUTER_ID,
    routerWasmSha256: parsed.REDEMPTION_AQUARIUS_ROUTER_WASM_SHA256,
    settlementAssetCode: parsed.REDEMPTION_SETTLEMENT_ASSET_CODE,
    settlementAssetIssuer: parsed.REDEMPTION_SETTLEMENT_ASSET_ISSUER,
    settlementAssetSac: parsed.REDEMPTION_SETTLEMENT_ASSET_SAC,
    buyPoolId: parsed.REDEMPTION_AQUARIUS_BUY_POOL_ID,
    buyPoolHash: parsed.REDEMPTION_AQUARIUS_BUY_POOL_HASH,
    poolWasmSha256Allowlist: parsed.REDEMPTION_AQUARIUS_POOL_WASM_SHA256_ALLOWLIST,
    sellPoolAllowlist: parsed.REDEMPTION_AQUARIUS_SELL_POOL_ALLOWLIST,
  };
  let aquarius: AquariusCycleConfig | null = null;
  if (parsed.REDEMPTION_FUNDING_MODE === "aquarius") {
    const missing = Object.entries(aquariusFields)
      .filter(([, value]) => !value)
      .map(([name]) => name);
    if (missing.length > 0) {
      throw new Error(`Aquarius funding mode is missing configuration: ${missing.join(", ")}`);
    }
    const required = aquariusFields as Record<keyof typeof aquariusFields, string>;
    const assertContract = (value: string, field: string): void => {
      if (!StrKey.isValidContract(value)) throw new Error(`${field} must be a valid contract ID`);
    };
    const assertHashes = (value: string, field: string): string[] => {
      const hashes = value
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);
      if (hashes.length === 0 || hashes.some((hash) => !/^[a-f0-9]{64}$/.test(hash))) {
        throw new Error(`${field} must contain comma-separated lowercase SHA-256 digests`);
      }
      return [...new Set(hashes)];
    };
    const apiUrl = new URL(required.apiUrl);
    if (
      apiUrl.protocol !== "https:" ||
      apiUrl.username ||
      apiUrl.password ||
      apiUrl.search ||
      apiUrl.hash
    ) {
      throw new Error(
        "REDEMPTION_AQUARIUS_API_URL must be an HTTPS URL without credentials, query, or fragment",
      );
    }
    assertContract(required.routerId, "REDEMPTION_AQUARIUS_ROUTER_ID");
    assertContract(required.settlementAssetSac, "REDEMPTION_SETTLEMENT_ASSET_SAC");
    assertContract(required.buyPoolId, "REDEMPTION_AQUARIUS_BUY_POOL_ID");
    if (!StrKey.isValidEd25519PublicKey(required.settlementAssetIssuer)) {
      throw new Error("REDEMPTION_SETTLEMENT_ASSET_ISSUER must be a valid Stellar public key");
    }
    if (!/^[A-Z0-9]{1,12}$/.test(required.settlementAssetCode)) {
      throw new Error("REDEMPTION_SETTLEMENT_ASSET_CODE must be a valid classic asset code");
    }
    const sellPoolAllowlist = required.sellPoolAllowlist
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (sellPoolAllowlist.length === 0) {
      throw new Error("REDEMPTION_AQUARIUS_SELL_POOL_ALLOWLIST cannot be empty");
    }
    for (const poolId of sellPoolAllowlist) {
      assertContract(poolId, "REDEMPTION_AQUARIUS_SELL_POOL_ALLOWLIST");
    }
    const routerHashes = assertHashes(
      required.routerWasmSha256,
      "REDEMPTION_AQUARIUS_ROUTER_WASM_SHA256",
    );
    const buyPoolHashes = assertHashes(required.buyPoolHash, "REDEMPTION_AQUARIUS_BUY_POOL_HASH");
    if (buyPoolHashes.length !== 1) {
      throw new Error("REDEMPTION_AQUARIUS_BUY_POOL_HASH must contain exactly one pool hash");
    }
    aquarius = {
      ...(sizing ? { sizing } : {}),
      apiUrl: apiUrl.toString().replace(/\/$/, ""),
      routerId: required.routerId,
      routerWasmSha256: routerHashes[0] as string,
      settlementAssetCode: required.settlementAssetCode,
      settlementAssetIssuer: required.settlementAssetIssuer,
      settlementAssetSac: required.settlementAssetSac,
      buyPoolId: required.buyPoolId,
      buyPoolHash: buyPoolHashes[0] as string,
      poolWasmSha256Allowlist: assertHashes(
        required.poolWasmSha256Allowlist,
        "REDEMPTION_AQUARIUS_POOL_WASM_SHA256_ALLOWLIST",
      ),
      sellPoolAllowlist: [...new Set(sellPoolAllowlist)],
      buyBufferBps: parsed.REDEMPTION_CYCLE_BUY_BUFFER_BPS,
      buySlippageBps: parsed.REDEMPTION_CYCLE_BUY_SLIPPAGE_BPS,
      sellSlippageBps: parsed.REDEMPTION_CYCLE_SELL_SLIPPAGE_BPS,
      minimumProfitBaseUnits: parsed.REDEMPTION_CYCLE_MIN_PROFIT_BASE_UNITS,
      minimumSettlementReserveBaseUnits: parsed.REDEMPTION_CYCLE_MIN_SETTLEMENT_RESERVE_BASE_UNITS,
      maximumRouteHops: parsed.REDEMPTION_CYCLE_MAX_ROUTE_HOPS,
      quoteTtlMs: parsed.REDEMPTION_CYCLE_QUOTE_TTL_MS,
    };
  }
  if (
    Boolean(parsed.REDEMPTION_LOG_TELEGRAM_TOKEN) !==
    Boolean(parsed.REDEMPTION_LOG_TELEGRAM_CHAT_ID)
  ) {
    throw new Error("redemption Telegram token and chat ID must be configured together");
  }
  // A keeper that only quotes needs no 5 s snapshot; one that can execute keeps the 5 s cadence.
  // Settings an operator wrote before these defaults changed must keep loading, so whichever of
  // the two is unset is derived from the other so that the pair is compatible (the freshness
  // bound must cover two poll intervals), and only an explicit pair that breaks the rule fails.
  const defaultPollMs = parsed.REDEMPTION_EXECUTION_ENABLED ? 5_000 : 30_000;
  const explicitAgeMs = parsed.REDEMPTION_MAX_SNAPSHOT_AGE_MS;
  const pollIntervalMs =
    parsed.REDEMPTION_POLL_INTERVAL_MS ??
    // Age only: the default cadence if the bound allows it, else the old 5 s default, else the
    // fastest cadence the bound can hold (floor(age / 2); the schema keeps both bounds above 1 s).
    (explicitAgeMs === undefined || defaultPollMs * 2 <= explicitAgeMs
      ? defaultPollMs
      : Math.min(5_000, Math.floor(explicitAgeMs / 2)));
  const maxSnapshotAgeMs = explicitAgeMs ?? Math.max(15_000, pollIntervalMs * 2);
  if (maxSnapshotAgeMs < pollIntervalMs * 2) {
    throw new Error("REDEMPTION_MAX_SNAPSHOT_AGE_MS must be at least two poll intervals");
  }
  const viewerPublicKey =
    parsed.REDEMPTION_VIEWER_PUBLIC_KEY ?? parsed.VIEWER_PUBLIC_KEY ?? signerPublicKey;
  if (!viewerPublicKey || !StrKey.isValidEd25519PublicKey(viewerPublicKey)) {
    throw new Error("a valid REDEMPTION_VIEWER_PUBLIC_KEY or VIEWER_PUBLIC_KEY is required");
  }
  if (
    parsed.REDEMPTION_EXECUTION_ENABLED &&
    signerPublicKey &&
    viewerPublicKey !== signerPublicKey
  ) {
    throw new Error("redemption viewer public key must match the execution signer");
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
  if (parsed.REDEMPTION_RESOLUTION_RPC_QUORUM > deployment.rpcUrls.length) {
    throw new Error("REDEMPTION_RESOLUTION_RPC_QUORUM cannot exceed the configured read RPC count");
  }
  if (
    aquarius &&
    new Asset(aquarius.settlementAssetCode, aquarius.settlementAssetIssuer).contractId(
      deployment.networkPassphrase,
    ) !== aquarius.settlementAssetSac
  ) {
    throw new Error("settlement asset code and issuer do not derive to the configured SAC");
  }
  if (aquarius && aquarius.settlementAssetSac === deployment.starUsd.sac) {
    throw new Error("settlement asset must be different from starUSD");
  }

  return {
    runtime: {
      environment: parsed.LUCENT_ENV,
      viewerPublicKey,
      executionEnabled: parsed.REDEMPTION_EXECUTION_ENABLED,
      submitEnabled: parsed.REDEMPTION_SUBMIT_ENABLED,
      allowTestnetExecution: parsed.REDEMPTION_ALLOW_TESTNET_EXECUTION,
      automationEnabled: parsed.REDEMPTION_AUTOMATION_ENABLED,
      fundingMode: parsed.REDEMPTION_FUNDING_MODE,
      cycleExecutionEnabled: parsed.REDEMPTION_CYCLE_EXECUTION_ENABLED,
      aquarius,
      requireApproval: parsed.REDEMPTION_REQUIRE_APPROVAL,
      operatorToken: parsed.REDEMPTION_OPERATOR_TOKEN ?? null,
      signerBackend: parsed.REDEMPTION_SIGNER_BACKEND,
      signerPublicKey,
      signerSocketPath,
      signerTimeoutMs: parsed.REDEMPTION_SIGNER_TIMEOUT_MS,
      redeemerSecret: parsed.REDEMPTION_REDEEMER_SECRET ?? null,
      amount: parsed.REDEMPTION_AMOUNT_BASE_UNITS,
      maximumFee: (parsed.REDEMPTION_MAX_FEE_BPS * RATE_SCALE) / 10_000n,
      maximumFeeBps: parsed.REDEMPTION_MAX_FEE_BPS,
      dataPath: resolve(parsed.REDEMPTION_DATA_PATH),
      pollIntervalMs,
      maxSnapshotAgeMs,
      dependencyPollIntervalMs: parsed.REDEMPTION_DEPENDENCY_POLL_INTERVAL_MS,
      port: parsed.REDEMPTION_PORT,
      host: parsed.REDEMPTION_HOST,
      logLevel: parsed.REDEMPTION_LOG_LEVEL,
      transactionTimeoutSeconds: parsed.REDEMPTION_TX_TIMEOUT_SECONDS,
      authLedgerTtl: parsed.REDEMPTION_AUTH_LEDGER_TTL,
      confirmationPollMs: parsed.REDEMPTION_CONFIRMATION_POLL_MS,
      minimumSignerBalanceStroops: parsed.REDEMPTION_MIN_SIGNER_BALANCE_STROOPS,
      minimumInclusionFeeStroops: parsed.REDEMPTION_MIN_INCLUSION_FEE_STROOPS,
      inclusionFeePercentile:
        parsed.REDEMPTION_INCLUSION_FEE_PERCENTILE === "off"
          ? null
          : parsed.REDEMPTION_INCLUSION_FEE_PERCENTILE,
      inclusionFeeMultiplierBps: parsed.REDEMPTION_INCLUSION_FEE_MULTIPLIER_BPS,
      inclusionFeeFlatStroops: parsed.REDEMPTION_INCLUSION_FEE_FLAT_STROOPS,
      maximumTransactionFeeStroops: parsed.REDEMPTION_MAX_TRANSACTION_FEE_STROOPS,
      inventoryCostBps: parsed.REDEMPTION_INVENTORY_COST_BPS,
      minimumProfitBaseUnits: parsed.REDEMPTION_MIN_PROFIT_BASE_UNITS,
      minimumCollateralOutputBaseUnits: parsed.REDEMPTION_MIN_COLLATERAL_OUTPUT_BASE_UNITS,
      minimumStarUsdReserveBaseUnits: parsed.REDEMPTION_MIN_STARUSD_RESERVE_BASE_UNITS,
      cooldownMs: parsed.REDEMPTION_COOLDOWN_MS,
      policyRetryMs: parsed.REDEMPTION_POLICY_RETRY_MS,
      approvalTtlMs: parsed.REDEMPTION_APPROVAL_TTL_MS,
      alertCooldownMs: parsed.REDEMPTION_ALERT_COOLDOWN_MS,
      logTelegramToken: parsed.REDEMPTION_LOG_TELEGRAM_TOKEN ?? null,
      logTelegramChatId: parsed.REDEMPTION_LOG_TELEGRAM_CHAT_ID ?? null,
      lens: resolveLensConfig(parsed),
      rpcHeaders: parseHeaders(parsed.LUCENT_RPC_HEADERS_FILE, "LUCENT_RPC_HEADERS_FILE"),
      submitRpcHeaders: parseHeaders(
        parsed.LUCENT_SUBMIT_RPC_HEADERS_FILE,
        "LUCENT_SUBMIT_RPC_HEADERS_FILE",
      ),
      rpcTimeoutMs: parsed.REDEMPTION_RPC_TIMEOUT_MS,
      rpcFailureThreshold: parsed.REDEMPTION_RPC_FAILURE_THRESHOLD,
      rpcCooldownMs: parsed.REDEMPTION_RPC_COOLDOWN_MS,
      rpcLimiter: resolveRpcLimiterConfig({
        maxConcurrency: parsed.REDEMPTION_RPC_MAX_CONCURRENCY,
        requestsPerSecond: parsed.REDEMPTION_RPC_MAX_REQUESTS_PER_SECOND,
        queueTimeoutMs: parsed.REDEMPTION_RPC_QUEUE_TIMEOUT_MS,
        executionQueueTimeoutMs: parsed.REDEMPTION_RPC_EXECUTION_QUEUE_TIMEOUT_MS,
        readRetries: parsed.REDEMPTION_RPC_READ_RETRIES,
      }),
      resolutionRpcQuorum: parsed.REDEMPTION_RESOLUTION_RPC_QUORUM,
      submitRpcTimeoutMs: parsed.REDEMPTION_SUBMIT_RPC_TIMEOUT_MS,
    },
    deployment,
  };
}
