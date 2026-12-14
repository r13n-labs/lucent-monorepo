import type { TroveSnapshot } from "../../shared/domain/trove.js";
import type { OperationalAlert } from "../../shared/observability/alert-sink.js";
import type { NormalizedBranch } from "../config/types.js";
import type {
  LiquidationAttempt,
  LiquidationAttemptPatch,
  LiquidationAttemptState,
} from "../domain/liquidation-attempt.js";
import type { EventCheckpoint, ProtocolEvent } from "../domain/protocol-event.js";
import type { BranchPolicy } from "./lucent-reader.js";

export type StoredBranchState = {
  branchId: string;
  ready: boolean;
  latestLedger: bigint | null;
  effectivePrice: bigint | null;
  minimumCollateralRatio: bigint | null;
  activeCount: bigint | null;
  lastZombieTrove: number | null;
  stabilityPoolDeposits: bigint | null;
  bootstrapping: boolean | null;
  mintingDebtAllowed: boolean | null;
  pauseGuardian: string | null;
  shutdown: boolean | null;
  compatibility: "unknown" | "read-compatible" | "verified" | "incompatible";
  lastReconciledAt: string | null;
  lastError: string | null;
  eventCursor: string | null;
  eventLedger: bigint | null;
  compatibilityBlocked: boolean;
  compatibilityBlockReason: string | null;
  executionBlockedReason: string | null;
};

export type BranchStateUpdate = {
  branchId: string;
  policy: BranchPolicy;
  compatibility: StoredBranchState["compatibility"];
  troves: TroveSnapshot[];
  ready: boolean;
  reconciledAt?: string;
};

export type SignerLease = {
  networkFingerprint: string;
  sourceAccount: string;
  instanceId: string;
  generation: number;
  heartbeatAt: string;
  expiresAt: string;
  owningAttemptId: string | null;
};

export type PendingAlert = {
  id: string;
  branchId: string;
  alert: OperationalAlert;
  createdAt: string;
};

export type PendingAlertInput = Pick<PendingAlert, "id" | "branchId" | "alert">;

export type LiquidationSuppression = {
  branchId: string;
  fingerprint: string;
  reason: string;
  updatedAt: string;
};

export interface StateStore {
  registerBranch(
    branch: NormalizedBranch,
    fingerprint: string,
    approvedCompatibilityFingerprint?: string | null,
  ): void;
  saveReconciliation(input: {
    branch: NormalizedBranch;
    policy: BranchPolicy;
    compatibility: StoredBranchState["compatibility"];
    troves: TroveSnapshot[];
    reconciledAt: string;
  }): void;
  savePolicyRefresh(input: {
    branchId: string;
    policy: BranchPolicy;
    compatibility: StoredBranchState["compatibility"];
    troves: TroveSnapshot[];
  }): void;
  saveFailure(branchId: string, error: string): void;
  setBranchReady(branchId: string, ready: boolean, error?: string | null): void;
  blockBranchCompatibility(branchId: string, reason: string): void;
  blockBranchExecution(branchId: string, reason: string): void;
  commitEventPage(input: {
    branchId: string;
    checkpoint: EventCheckpoint;
    events: ProtocolEvent[];
    update: BranchStateUpdate | null;
    alerts?: PendingAlertInput[];
  }): void;
  listPendingAlerts(branchId: string, limit: number): PendingAlert[];
  markAlertDelivered(id: string): boolean;
  getLiquidationSuppression(branchId: string): LiquidationSuppression | null;
  saveLiquidationSuppression(input: Omit<LiquidationSuppression, "updatedAt">): void;
  clearLiquidationSuppression(branchId: string): void;
  listTroves(branchId: string): TroveSnapshot[];
  getTrove(branchId: string, troveId: number): TroveSnapshot | null;
  listBranchStates(): StoredBranchState[];
  getBranchState(branchId: string): StoredBranchState | null;
  createLiquidationAttempt(input: {
    id: string;
    networkFingerprint: string;
    branchId: string;
    sourceAccount: string;
    troveIds: number[];
    createdAt?: string;
  }): LiquidationAttempt;
  transitionLiquidationAttempt(
    id: string,
    nextState: LiquidationAttemptState,
    patch?: LiquidationAttemptPatch,
  ): LiquidationAttempt;
  getLiquidationAttempt(id: string): LiquidationAttempt | null;
  getActiveLiquidationAttempt(
    networkFingerprint: string,
    sourceAccount: string,
  ): LiquidationAttempt | null;
  listActiveLiquidationAttempts(): LiquidationAttempt[];
  acquireSignerLease(input: {
    networkFingerprint: string;
    sourceAccount: string;
    instanceId: string;
    now: string;
    expiresAt: string;
  }): SignerLease | null;
  renewSignerLease(lease: SignerLease, now: string, expiresAt: string): SignerLease | null;
  bindSignerLease(lease: SignerLease, attemptId: string | null): SignerLease;
  markLiquidationSendStarted(input: {
    attemptId: string;
    lease: SignerLease;
    now: string;
    expiresAt: string;
  }): { attempt: LiquidationAttempt; lease: SignerLease };
  releaseSignerLease(lease: SignerLease): boolean;
  getSignerLease(networkFingerprint: string, sourceAccount: string): SignerLease | null;
  close(): void;
}
