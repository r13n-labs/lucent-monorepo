import type { NormalizedDeployment } from "../../shared/config/deployment-types.js";
import type { RpcLimiterConfig } from "../../shared/config/rpc-limiter.js";
import type { LensConfig } from "../../shared/stellar/lens/lens-config.js";

export type {
  BranchContracts,
  ContractFingerprints,
  NormalizedAsset,
  NormalizedBranch,
  NormalizedDeployment,
} from "../../shared/config/deployment-types.js";

export type RuntimeConfig = {
  environment: "local" | "testnet" | "mainnet";
  deploymentFile: string;
  viewerPublicKey: string;
  executionEnabled: boolean;
  allowTestnetExecution: boolean;
  liquidatorSecret: string | null;
  dataPath: string;
  pollIntervalMs: number;
  reconcileIntervalMs: number;
  rpcProbeIntervalMs: number;
  /** Pacing of requests to the RPC endpoint (concurrency, rate, queue deadlines, read retries). */
  rpcLimiter: RpcLimiterConfig;
  eventPageSize: number;
  eventReplayMaxPages: number;
  maxEventLagLedgers: bigint;
  workerRestartBaseMs: number;
  workerRestartMaxMs: number;
  maxTraversalNodes: number;
  readConcurrency: number;
  warningRatioBps: bigint;
  transactionTimeoutSeconds: number;
  authLedgerTtl: number;
  minimumInclusionFeeStroops: bigint;
  inclusionFeePercentile: import("../../shared/domain/transaction-policy.js").FeePercentile | null;
  inclusionFeeMultiplierBps: bigint;
  inclusionFeeFlatStroops: bigint;
  maximumTransactionFeeStroops: bigint;
  minimumSignerBalanceStroops: bigint;
  signerLeaseSeconds: number;
  confirmationPollMs: number;
  resolutionRpcQuorum: number;
  fastMode: boolean;
  port: number;
  host: string;
  logLevel: string;
  alertCooldownMs: number;
  lokiHost: string | null;
  lokiLevel: "debug" | "info" | "warn" | "error";
  lokiBasicAuth: string | null;
  botTelegramToken: string | null;
  telegramAdminChatIds: string[];
  logTelegramToken: string | null;
  logTelegramChatId: string | null;
  /** The optional lens contract for monitoring reads; null leaves every read individual. */
  lens: LensConfig | null;
  rpcHeaders: Record<string, string>;
  submitRpcHeaders: Record<string, string>;
};

export type AppConfig = {
  runtime: RuntimeConfig;
  deployment: NormalizedDeployment;
};
