import type { NormalizedDeployment } from "../shared/config/deployment-types.js";

export type Category =
  | "rpc"
  | "indexer"
  | "oracle"
  | "bots"
  | "transactions"
  | "admin"
  | "redemptions"
  | "liquidations"
  | "risk";
export type CheckStatus = "ok" | "warning" | "critical" | "unknown";
export type Check = {
  key: string;
  category: Category;
  status: CheckStatus;
  summary: string;
  observedAt: string;
  /** Source ledger, timestamp, or other distinct evidence identity. */
  evidence: string;
  /** False for explicitly unconfigured coverage, which remains visible in status. */
  notify?: boolean;
  details: Record<string, string | number | boolean | null>;
};
export type MonitorEvent = {
  id: string;
  category: "transactions" | "admin" | "redemptions" | "liquidations";
  severity: "info" | "warning" | "critical";
  summary: string;
  observedAt: string;
  details: Record<string, string | number | boolean | null>;
};
export type Collection = {
  checks: Check[];
  events: MonitorEvent[];
  checkpoints: Record<string, string>;
};
export type BotTarget = {
  name: string;
  url: string;
  kind: "liquidation" | "redemption" | "ttl";
  maxAgeMs: number;
};
export type MonitoringConfig = {
  deployment: NormalizedDeployment;
  viewerPublicKey: string;
  rpcHeaders: Record<string, string>;
  graphqlUrl: string | null;
  indexerFingerprint: string | null;
  bots: BotTarget[];
  watchedAccounts: string[];
  dataPath: string;
  host: string;
  port: number;
  pollIntervalMs: number;
  requestTimeoutMs: number;
  maxLedgerAgeSeconds: number;
  maxRpcLagLedgers: number;
  maxIndexerLagLedgers: number;
  maxObservationAgeMs: number;
  oracleWarningAgeSeconds: number;
  oracleSourceWarningBps?: number;
  debtCapWarningBps: number;
  minimumSpCoverageBps: number;
  pageSize: number;
  maxPages: number;
  eventStartLedger: number | null;
  warningDwellMs: number;
  recoveryDwellMs: number;
  reminderMs: number;
  telegram: { token: string; chatId: string; topicId: number | null } | null;
};
export type Notification = {
  id: string;
  kind: "incident" | "recovery" | "event";
  category: Category;
  severity: "info" | "warning" | "critical";
  summary: string;
  createdAt: string;
  details: Record<string, string | number | boolean | null>;
};
