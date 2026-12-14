import { createHash } from "node:crypto";
import { chmodSync, createReadStream, existsSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import Database from "better-sqlite3";

import { bigintJson as safeJson } from "../../shared/serialization/json.js";
import {
  verifyDatabaseFile,
  backupDatabase,
  restoreDatabase,
} from "../../shared/storage/database-files.js";
import {
  REDEMPTION_ATTEMPT_STATES,
  type RedemptionAttempt,
  type RedemptionAttemptPatch,
  type RedemptionAttemptState,
  assertRedemptionTransition,
  isTerminalRedemptionState,
} from "../domain/attempt.js";
import { redemptionIterations } from "../domain/batching.js";
import {
  REDEMPTION_CYCLE_STATES,
  type RedemptionCycle,
  type RedemptionCyclePatch,
  type RedemptionCyclePlan,
  type RedemptionCycleResult,
  type RedemptionCycleState,
  assertCycleTransition,
  feeStroopsToSettlement,
  isTerminalCycleState,
} from "../domain/cycle.js";
import { sizingEvidenceSchema } from "../domain/sizing.js";
import {
  SWAP_ATTEMPT_STATES,
  type SwapAttempt,
  type SwapAttemptPatch,
  type SwapAttemptState,
  assertSwapTransition,
  isTerminalSwapState,
} from "../domain/swap-attempt.js";
import type { RedemptionResult } from "../ports/redemption-executor.js";
import type { SwapQuote } from "../ports/swap-executor.js";
import type { TransactionAuditEvidence } from "../ports/transaction-auditor.js";
import {
  CYCLE_RECONCILIATION_OUTCOMES,
  type CycleBalanceSnapshot,
  type CycleLegAudit,
  type CycleReconciliation,
  type CycleReconciliationEvidence,
  type CycleReconciliationOutcome,
  expectedCycleLegAuditIssue,
} from "../services/cycle-reconciliation.js";

type AttemptRow = {
  id: string;
  network_fingerprint: string;
  source_account: string;
  amount: string;
  maximum_fee: string;
  state: RedemptionAttemptState;
  preflight_json: string;
  simulation_ledger: string | null;
  simulation_result_json: string | null;
  signed_envelope_xdr: string | null;
  transaction_hash: string | null;
  source_sequence: string | null;
  max_time: string | null;
  total_fee: string | null;
  actual_fee_stroops: string | null;
  send_started_at: string | null;
  submission_status: string | null;
  submission_response_json: string | null;
  result_json: string | null;
  confirmed_ledger: string | null;
  error_classification: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

type ControlRow = {
  paused: number;
  approval_pending: number;
  approval_expires_at: string | null;
  approval_scope: string | null;
  updated_at: string;
};

type SwapAttemptRow = {
  id: string;
  cycle_id: string;
  network_fingerprint: string;
  source_account: string;
  leg: SwapAttempt["leg"];
  state: SwapAttemptState;
  quote_json: string;
  simulation_ledger: string | null;
  simulation_result_json: string | null;
  signed_envelope_xdr: string | null;
  transaction_hash: string | null;
  source_sequence: string | null;
  max_time: string | null;
  total_fee: string | null;
  actual_fee_stroops: string | null;
  send_started_at: string | null;
  submission_status: string | null;
  submission_response_json: string | null;
  amount_out: string | null;
  confirmed_ledger: string | null;
  error_classification: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

type CycleRow = {
  id: string;
  network_fingerprint: string;
  source_account: string;
  state: RedemptionCycleState;
  plan_json: string;
  buy_attempt_id: string;
  redemption_attempt_id: string;
  sell_attempt_id: string;
  result_json: string | null;
  error_classification: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

type CycleReconciliationRow = {
  id: string;
  cycle_id: string;
  network_fingerprint: string;
  source_account: string;
  outcome: CycleReconciliationOutcome;
  releases_exposure: number;
  operator_id: string;
  note: string;
  evidence_json: string;
  created_at: string;
};

export type RedemptionDatabaseIntegrityReport = {
  integrity: "ok";
  attempts: number;
  swapAttempts: number;
  cycles: number;
  reconciliations: number;
  controlRows: number;
};

export type RedemptionDatabaseCopyReport = RedemptionDatabaseIntegrityReport & {
  path: string;
  bytes: number;
  sha256: string;
};

export type RedemptionControl = {
  paused: boolean;
  approvalPending: boolean;
  approvalExpiresAt: string | null;
  updatedAt: string;
};

const MIGRATION = `
  CREATE TABLE IF NOT EXISTS redemption_attempts (
    id TEXT PRIMARY KEY,
    network_fingerprint TEXT NOT NULL,
    source_account TEXT NOT NULL,
    amount TEXT NOT NULL,
    maximum_fee TEXT NOT NULL,
    state TEXT NOT NULL,
    preflight_json TEXT NOT NULL,
    simulation_ledger TEXT,
    simulation_result_json TEXT,
    signed_envelope_xdr TEXT,
    transaction_hash TEXT,
    source_sequence TEXT,
    max_time TEXT,
    total_fee TEXT,
    actual_fee_stroops TEXT,
    send_started_at TEXT,
    submission_status TEXT,
    submission_response_json TEXT,
    result_json TEXT,
    confirmed_ledger TEXT,
    error_classification TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS redemption_attempts_one_active_source
    ON redemption_attempts(network_fingerprint, source_account)
    WHERE state IN ('Created', 'Simulating', 'Simulated', 'Signed', 'SendStarted', 'Submitted', 'Ambiguous');

  CREATE INDEX IF NOT EXISTS redemption_attempts_created
    ON redemption_attempts(created_at);

  CREATE INDEX IF NOT EXISTS redemption_attempts_source_state_completed
    ON redemption_attempts(network_fingerprint, source_account, state, completed_at DESC);

  CREATE TABLE IF NOT EXISTS redemption_swap_attempts (
    id TEXT PRIMARY KEY,
    cycle_id TEXT NOT NULL,
    network_fingerprint TEXT NOT NULL,
    source_account TEXT NOT NULL,
    leg TEXT NOT NULL,
    state TEXT NOT NULL,
    quote_json TEXT NOT NULL,
    simulation_ledger TEXT,
    simulation_result_json TEXT,
    signed_envelope_xdr TEXT,
    transaction_hash TEXT,
    source_sequence TEXT,
    max_time TEXT,
    total_fee TEXT,
    actual_fee_stroops TEXT,
    send_started_at TEXT,
    submission_status TEXT,
    submission_response_json TEXT,
    amount_out TEXT,
    confirmed_ledger TEXT,
    error_classification TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS redemption_swap_attempts_one_active_source
    ON redemption_swap_attempts(network_fingerprint, source_account)
    WHERE state IN ('Created', 'Simulating', 'Simulated', 'Signed', 'SendStarted', 'Submitted', 'Ambiguous');

  CREATE INDEX IF NOT EXISTS redemption_swap_attempts_created
    ON redemption_swap_attempts(created_at);

  CREATE TABLE IF NOT EXISTS redemption_cycles (
    id TEXT PRIMARY KEY,
    network_fingerprint TEXT NOT NULL,
    source_account TEXT NOT NULL,
    state TEXT NOT NULL,
    plan_json TEXT NOT NULL,
    buy_attempt_id TEXT NOT NULL UNIQUE,
    redemption_attempt_id TEXT NOT NULL UNIQUE,
    sell_attempt_id TEXT NOT NULL UNIQUE,
    result_json TEXT,
    error_classification TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS redemption_cycles_one_active_source
    ON redemption_cycles(network_fingerprint, source_account)
    WHERE state IN ('Created', 'Buying', 'Bought', 'Redeeming', 'Redeemed', 'Selling');

  CREATE INDEX IF NOT EXISTS redemption_cycles_created
    ON redemption_cycles(created_at);

  CREATE INDEX IF NOT EXISTS redemption_cycles_source_state_completed
    ON redemption_cycles(network_fingerprint, source_account, state, completed_at DESC);

  CREATE TABLE IF NOT EXISTS redemption_control (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    paused INTEGER NOT NULL CHECK(paused IN (0, 1)),
    approval_pending INTEGER NOT NULL CHECK(approval_pending IN (0, 1)),
    approval_expires_at TEXT,
    approval_scope TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS redemption_cycle_reconciliations (
    id TEXT PRIMARY KEY,
    cycle_id TEXT NOT NULL,
    network_fingerprint TEXT NOT NULL,
    source_account TEXT NOT NULL,
    outcome TEXT NOT NULL,
    releases_exposure INTEGER NOT NULL CHECK(releases_exposure IN (0, 1)),
    operator_id TEXT NOT NULL,
    note TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY(cycle_id) REFERENCES redemption_cycles(id)
  );

  CREATE INDEX IF NOT EXISTS redemption_cycle_reconciliations_cycle_created
    ON redemption_cycle_reconciliations(cycle_id, created_at DESC);

  CREATE UNIQUE INDEX IF NOT EXISTS redemption_cycle_one_exposure_release
    ON redemption_cycle_reconciliations(cycle_id)
    WHERE releases_exposure = 1;

  CREATE UNIQUE INDEX IF NOT EXISTS redemption_cycle_one_exposure_checkpoint
    ON redemption_cycle_reconciliations(cycle_id)
    WHERE outcome = 'VerifiedExposed';

  CREATE TRIGGER IF NOT EXISTS redemption_cycle_reconciliations_no_update
    BEFORE UPDATE ON redemption_cycle_reconciliations
    BEGIN
      SELECT RAISE(ABORT, 'redemption cycle reconciliation records are append-only');
    END;

  CREATE TRIGGER IF NOT EXISTS redemption_cycle_reconciliations_no_delete
    BEFORE DELETE ON redemption_cycle_reconciliations
    BEGIN
      SELECT RAISE(ABORT, 'redemption cycle reconciliation records are append-only');
    END;

`;

function jsonObject(value: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${label} contains invalid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function bigintField(
  value: Record<string, unknown>,
  key: string,
  label: string,
  allowNegative = false,
): bigint {
  const raw = value[key];
  if (typeof raw !== "string" || !(allowNegative ? /^-?\d+$/ : /^\d+$/).test(raw)) {
    throw new Error(
      `${label}.${key} must be a${allowNegative ? "n" : " non-negative"} integer string`,
    );
  }
  return BigInt(raw);
}

function bigintAliasField(
  value: Record<string, unknown>,
  key: string,
  legacyKey: string,
  label: string,
  allowNegative = false,
): bigint {
  if (value[key] !== undefined) return bigintField(value, key, label, allowNegative);
  return bigintField(value, legacyKey, label, allowNegative);
}

function optionalBigintField(
  value: Record<string, unknown>,
  key: string,
  label: string,
  allowNegative = false,
): bigint | null {
  if (value[key] === undefined || value[key] === null) return null;
  return bigintField(value, key, label, allowNegative);
}

function optionalStoredBigint(value: string | null, label: string): bigint | null {
  if (value === null) return null;
  if (!/^\d+$/.test(value)) throw new Error(`${label} must be a non-negative integer string`);
  return BigInt(value);
}

function storedBigint(value: string, label: string): bigint {
  const parsed = optionalStoredBigint(value, label);
  if (parsed === null) throw new Error(`${label} is required`);
  return parsed;
}

function assertStoredTimestamp(value: string, label: string): void {
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${label} must be a valid timestamp`);
}

function stringField(value: Record<string, unknown>, key: string, label: string): string {
  const raw = value[key];
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(`${label}.${key} must be a non-empty string`);
  }
  return raw;
}

function nullableStringField(
  value: Record<string, unknown>,
  key: string,
  label: string,
): string | null {
  const raw = value[key];
  if (raw === null) return null;
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(`${label}.${key} must be a non-empty string or null`);
  }
  return raw;
}

function booleanField(value: Record<string, unknown>, key: string, label: string): boolean {
  const raw = value[key];
  if (typeof raw !== "boolean") throw new Error(`${label}.${key} must be a boolean`);
  return raw;
}

function auditEvidenceFromUnknown(raw: unknown, label: string): TransactionAuditEvidence | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} must be an object or null`);
  }
  const value = raw as Record<string, unknown>;
  if (!["SUCCESS", "FAILED", "NOT_FOUND"].includes(String(value.status))) {
    throw new Error(`${label}.status is invalid`);
  }
  const createdAt = nullableStringField(value, "createdAt", label);
  if (createdAt !== null && !Number.isFinite(Date.parse(createdAt))) {
    throw new Error(`${label}.createdAt is invalid`);
  }
  if (!Array.isArray(value.tokenTransfers)) {
    throw new Error(`${label}.tokenTransfers must be an array`);
  }
  const tokenTransfers = value.tokenTransfers.map((rawTransfer, index) => {
    const transferLabel = `${label}.tokenTransfers[${index}]`;
    if (!rawTransfer || typeof rawTransfer !== "object" || Array.isArray(rawTransfer)) {
      throw new Error(`${transferLabel} must be an object`);
    }
    const transfer = rawTransfer as Record<string, unknown>;
    const amount = bigintField(transfer, "amount", transferLabel);
    if (amount <= 0n) throw new Error(`${transferLabel}.amount must be positive`);
    return {
      tokenContract: stringField(transfer, "tokenContract", transferLabel),
      from: stringField(transfer, "from", transferLabel),
      to: stringField(transfer, "to", transferLabel),
      amount,
    };
  });
  return {
    transactionHash: stringField(value, "transactionHash", label),
    status: value.status as TransactionAuditEvidence["status"],
    sourceAccount: nullableStringField(value, "sourceAccount", label),
    sourceSequence: optionalBigintField(value, "sourceSequence", label),
    feeSource: nullableStringField(value, "feeSource", label),
    feeBump: booleanField(value, "feeBump", label),
    ledger: optionalBigintField(value, "ledger", label),
    createdAt,
    actualFeeStroops: optionalBigintField(value, "actualFeeStroops", label),
    latestLedger: bigintField(value, "latestLedger", label),
    latestLedgerCloseTime: bigintField(value, "latestLedgerCloseTime", label),
    tokenTransfers,
  };
}

function legAuditFromUnknown(raw: unknown, label: string): CycleLegAudit {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const value = raw as Record<string, unknown>;
  return {
    attemptId: stringField(value, "attemptId", label),
    persistedState: nullableStringField(value, "persistedState", label),
    transaction: auditEvidenceFromUnknown(value.transaction, `${label}.transaction`),
    conclusive: booleanField(value, "conclusive", label),
    issue: nullableStringField(value, "issue", label),
  };
}

function balanceSnapshotFromUnknown(raw: unknown, label: string): CycleBalanceSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const value = raw as Record<string, unknown>;
  const observedAt = stringField(value, "observedAt", label);
  if (!Number.isFinite(Date.parse(observedAt))) throw new Error(`${label}.observedAt is invalid`);
  return {
    settlement: bigintField(value, "settlement", label),
    starUsd: bigintField(value, "starUsd", label),
    collateral: bigintField(value, "collateral", label),
    native: bigintField(value, "native", label),
    observedAt,
  };
}

function reconciliationEvidenceFromJson(value: string): CycleReconciliationEvidence {
  const raw = jsonObject(value, "persisted cycle reconciliation evidence");
  if (!Array.isArray(raw.issues) || raw.issues.some((issue) => typeof issue !== "string")) {
    throw new Error("persisted cycle reconciliation evidence.issues must be a string array");
  }
  let neutralization: CycleReconciliationEvidence["neutralization"] = null;
  if (raw.neutralization !== null) {
    if (
      !raw.neutralization ||
      typeof raw.neutralization !== "object" ||
      Array.isArray(raw.neutralization)
    ) {
      throw new Error(
        "persisted cycle reconciliation evidence.neutralization must be an object or null",
      );
    }
    const item = raw.neutralization as Record<string, unknown>;
    if (!Array.isArray(item.externalTransactions) || item.externalTransactions.length === 0) {
      throw new Error("persisted neutralization externalTransactions must be a non-empty array");
    }
    neutralization = {
      checkpointReconciliationId: stringField(
        item,
        "checkpointReconciliationId",
        "persisted neutralization evidence",
      ),
      externalTransactions: item.externalTransactions.map((transaction, index) => {
        const parsed = auditEvidenceFromUnknown(
          transaction,
          `persisted neutralization evidence.externalTransactions[${index}]`,
        );
        if (!parsed) throw new Error("persisted neutralization transaction cannot be null");
        return parsed;
      }),
      starUsdRemoved: bigintField(
        item,
        "starUsdRemoved",
        "persisted neutralization evidence",
        true,
      ),
      collateralRemoved: bigintField(
        item,
        "collateralRemoved",
        "persisted neutralization evidence",
        true,
      ),
      settlementChange: bigintField(
        item,
        "settlementChange",
        "persisted neutralization evidence",
        true,
      ),
      externalActualFeeStroops: bigintField(
        item,
        "externalActualFeeStroops",
        "persisted neutralization evidence",
      ),
    };
  }
  return {
    allLegsConclusive: booleanField(
      raw,
      "allLegsConclusive",
      "persisted cycle reconciliation evidence",
    ),
    buy: legAuditFromUnknown(raw.buy, "persisted cycle reconciliation evidence.buy"),
    redemption: legAuditFromUnknown(
      raw.redemption,
      "persisted cycle reconciliation evidence.redemption",
    ),
    sell: legAuditFromUnknown(raw.sell, "persisted cycle reconciliation evidence.sell"),
    residualStarUsd: optionalBigintField(
      raw,
      "residualStarUsd",
      "persisted cycle reconciliation evidence",
    ),
    residualCollateral: optionalBigintField(
      raw,
      "residualCollateral",
      "persisted cycle reconciliation evidence",
    ),
    actualFeeStroops: bigintField(
      raw,
      "actualFeeStroops",
      "persisted cycle reconciliation evidence",
    ),
    estimatedActualFeeCostSettlement: optionalBigintField(
      raw,
      "estimatedActualFeeCostSettlement",
      "persisted cycle reconciliation evidence",
    ),
    grossSettlementProfit: optionalBigintField(
      raw,
      "grossSettlementProfit",
      "persisted cycle reconciliation evidence",
      true,
    ),
    estimatedNetProfitAfterActualFees: optionalBigintField(
      raw,
      "estimatedNetProfitAfterActualFees",
      "persisted cycle reconciliation evidence",
      true,
    ),
    balances: balanceSnapshotFromUnknown(
      raw.balances,
      "persisted cycle reconciliation evidence.balances",
    ),
    neutralization,
    issues: raw.issues as string[],
  };
}

function mapCycleReconciliation(row: CycleReconciliationRow): CycleReconciliation {
  if (!CYCLE_RECONCILIATION_OUTCOMES.includes(row.outcome)) {
    throw new Error(`cycle reconciliation ${row.id} has invalid outcome ${row.outcome}`);
  }
  if (
    (row.releases_exposure === 1) !==
    (row.outcome === "VerifiedClosed" || row.outcome === "VerifiedNeutralized")
  ) {
    throw new Error(`cycle reconciliation ${row.id} has inconsistent release metadata`);
  }
  assertStoredTimestamp(row.created_at, `cycle reconciliation ${row.id} creation time`);
  return {
    id: row.id,
    cycleId: row.cycle_id,
    networkFingerprint: row.network_fingerprint,
    sourceAccount: row.source_account,
    outcome: row.outcome,
    releasesExposure: row.releases_exposure === 1,
    operatorId: row.operator_id,
    note: row.note,
    evidence: reconciliationEvidenceFromJson(row.evidence_json),
    createdAt: row.created_at,
  };
}

function assertLegAuditMatchesAttempt(
  label: string,
  evidence: CycleLegAudit,
  attempt: RedemptionAttempt | SwapAttempt | null,
): void {
  if (evidence.persistedState !== (attempt?.state ?? null)) {
    throw new Error(`${label} reconciliation state does not match its persisted attempt`);
  }
  const expectedIssue = expectedCycleLegAuditIssue(attempt, evidence.transaction);
  if (evidence.issue !== expectedIssue || evidence.conclusive !== (expectedIssue === null)) {
    throw new Error(`${label} reconciliation conclusion does not match its attempt evidence`);
  }
}

function assertDerivedCycleEvidence(
  evidence: CycleReconciliationEvidence,
  buyAttempt: SwapAttempt | null,
  redemptionAttempt: RedemptionAttempt | null,
  sellAttempt: SwapAttempt | null,
): void {
  // A neutralization record carries post-action residuals. Its original leg residuals were
  // validated when the immutable VerifiedExposed checkpoint was appended and are rechecked below
  // against that exact checkpoint.
  if (evidence.neutralization) return;
  const boughtStarUsd =
    evidence.buy.transaction?.status === "SUCCESS" && buyAttempt?.state === "Confirmed"
      ? buyAttempt.amountOut
      : 0n;
  const redeemedStarUsd =
    evidence.redemption.transaction?.status === "SUCCESS" &&
    redemptionAttempt?.state === "Confirmed"
      ? (redemptionAttempt.result?.redeemedDebt ?? null)
      : 0n;
  const collateralReceived =
    evidence.redemption.transaction?.status === "SUCCESS" &&
    redemptionAttempt?.state === "Confirmed"
      ? (redemptionAttempt.result?.collateralSent ?? null)
      : 0n;
  const collateralSold =
    evidence.sell.transaction?.status === "SUCCESS" && sellAttempt?.state === "Confirmed"
      ? sellAttempt.quote.amountIn
      : 0n;
  let expectedResidualStarUsd: bigint | null = null;
  let expectedResidualCollateral: bigint | null = null;
  if (boughtStarUsd !== null && redeemedStarUsd !== null) {
    const difference = boughtStarUsd - redeemedStarUsd;
    expectedResidualStarUsd = difference < 0n ? null : difference;
  }
  if (collateralReceived !== null) {
    const difference = collateralReceived - collateralSold;
    expectedResidualCollateral = difference < 0n ? null : difference;
  }
  if (
    evidence.residualStarUsd !== expectedResidualStarUsd ||
    evidence.residualCollateral !== expectedResidualCollateral
  ) {
    throw new Error("cycle reconciliation residuals do not match its persisted leg results");
  }
  const settlementSpent =
    evidence.buy.transaction?.status === "SUCCESS" && buyAttempt?.state === "Confirmed"
      ? buyAttempt.quote.amountIn
      : 0n;
  const settlementReceived =
    evidence.sell.transaction?.status === "SUCCESS" && sellAttempt?.state === "Confirmed"
      ? sellAttempt.amountOut
      : 0n;
  const expectedGrossProfit =
    settlementReceived === null ? null : settlementReceived - settlementSpent;
  const expectedFeeEstimate =
    sellAttempt?.state === "Confirmed" &&
    sellAttempt.amountOut !== null &&
    sellAttempt.quote.amountIn > 0n
      ? feeStroopsToSettlement(
          evidence.actualFeeStroops,
          sellAttempt.quote.amountIn,
          sellAttempt.amountOut,
        )
      : null;
  const expectedNetProfit =
    expectedGrossProfit === null || expectedFeeEstimate === null
      ? null
      : expectedGrossProfit - expectedFeeEstimate;
  if (
    evidence.grossSettlementProfit !== expectedGrossProfit ||
    evidence.estimatedActualFeeCostSettlement !== expectedFeeEstimate ||
    evidence.estimatedNetProfitAfterActualFees !== expectedNetProfit
  ) {
    throw new Error("cycle reconciliation economics do not match its persisted leg results");
  }
}

function resultFromJson(value: string | null): RedemptionResult | null {
  if (!value) return null;
  const raw = jsonObject(value, "persisted redemption result");
  const branchesUsed = raw.branchesUsed;
  if (!Number.isSafeInteger(branchesUsed) || Number(branchesUsed) < 0) {
    throw new Error("persisted redemption result.branchesUsed must be a non-negative integer");
  }
  return {
    requestedDebt: bigintField(raw, "requestedDebt", "persisted redemption result"),
    allocatedDebt: bigintField(raw, "allocatedDebt", "persisted redemption result"),
    redeemedDebt: bigintField(raw, "redeemedDebt", "persisted redemption result"),
    collateralSent: bigintField(raw, "collateralSent", "persisted redemption result"),
    collateralFee: bigintField(raw, "collateralFee", "persisted redemption result"),
    branchesUsed: Number(branchesUsed),
  };
}

function quoteFromUnknown(raw: unknown, label: string): SwapQuote {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const value = raw as Record<string, unknown>;
  if (value.leg !== "buy-star-usd" && value.leg !== "sell-collateral") {
    throw new Error(`${label}.leg is invalid`);
  }
  if (value.kind !== "direct" && value.kind !== "chained") {
    throw new Error(`${label}.kind is invalid`);
  }
  if (!Array.isArray(value.route)) throw new Error(`${label}.route must be an array`);
  const route = value.route.map((hop, index) => {
    if (!hop || typeof hop !== "object" || Array.isArray(hop)) {
      throw new Error(`${label}.route[${index}] must be an object`);
    }
    const item = hop as Record<string, unknown>;
    return {
      poolId: stringField(item, "poolId", `${label}.route[${index}]`),
      poolHash: stringField(item, "poolHash", `${label}.route[${index}]`),
      tokenIn: stringField(item, "tokenIn", `${label}.route[${index}]`),
      tokenOut: stringField(item, "tokenOut", `${label}.route[${index}]`),
    };
  });
  if (value.swapChainXdr !== null && typeof value.swapChainXdr !== "string") {
    throw new Error(`${label}.swapChainXdr must be a string or null`);
  }
  const quotedAt = stringField(value, "quotedAt", label);
  if (!Number.isFinite(Date.parse(quotedAt))) throw new Error(`${label}.quotedAt is invalid`);
  const amountIn = bigintField(value, "amountIn", label);
  const quotedAmountOut = bigintField(value, "quotedAmountOut", label);
  const minimumAmountOut = bigintField(value, "minimumAmountOut", label);
  if (amountIn <= 0n || minimumAmountOut > quotedAmountOut) {
    throw new Error(`${label} has inconsistent amount bounds`);
  }
  return {
    leg: value.leg,
    kind: value.kind,
    inputToken: stringField(value, "inputToken", label),
    outputToken: stringField(value, "outputToken", label),
    amountIn,
    quotedAmountOut,
    minimumAmountOut,
    route,
    swapChainXdr: value.swapChainXdr,
    quotedAt,
  };
}

function quoteFromJson(value: string): SwapQuote {
  return quoteFromUnknown(jsonObject(value, "persisted swap quote"), "persisted swap quote");
}

function assertCompletionInvariant(
  record: string,
  terminal: boolean,
  completedAt: string | null,
): void {
  if (terminal !== (completedAt !== null)) {
    throw new Error(`${record} has inconsistent terminal-state metadata`);
  }
  if (completedAt !== null && !Number.isFinite(Date.parse(completedAt))) {
    throw new Error(`${record} has an invalid completion time`);
  }
}

function mapSwapAttempt(row: SwapAttemptRow): SwapAttempt {
  if (!SWAP_ATTEMPT_STATES.includes(row.state)) {
    throw new Error(`swap attempt ${row.id} has invalid state ${row.state}`);
  }
  assertCompletionInvariant(
    `swap attempt ${row.id}`,
    isTerminalSwapState(row.state),
    row.completed_at,
  );
  const totalFee = optionalStoredBigint(row.total_fee, `swap attempt ${row.id} total fee`);
  const actualFeeStroops = optionalStoredBigint(
    row.actual_fee_stroops,
    `swap attempt ${row.id} actual fee`,
  );
  if (actualFeeStroops !== null && totalFee !== null && actualFeeStroops > totalFee) {
    throw new Error(`swap attempt ${row.id} actual fee exceeds its persisted fee budget`);
  }
  assertStoredTimestamp(row.created_at, `swap attempt ${row.id} creation time`);
  assertStoredTimestamp(row.updated_at, `swap attempt ${row.id} update time`);
  return {
    id: row.id,
    cycleId: row.cycle_id,
    networkFingerprint: row.network_fingerprint,
    sourceAccount: row.source_account,
    leg: row.leg,
    state: row.state,
    quote: quoteFromJson(row.quote_json),
    simulationLedger: optionalStoredBigint(
      row.simulation_ledger,
      `swap attempt ${row.id} simulation ledger`,
    ),
    simulationResultJson: row.simulation_result_json,
    signedEnvelopeXdr: row.signed_envelope_xdr,
    transactionHash: row.transaction_hash,
    sourceSequence: optionalStoredBigint(
      row.source_sequence,
      `swap attempt ${row.id} source sequence`,
    ),
    maxTime: optionalStoredBigint(row.max_time, `swap attempt ${row.id} maximum time`),
    totalFee,
    actualFeeStroops,
    sendStartedAt: row.send_started_at,
    submissionStatus: row.submission_status,
    submissionResponseJson: row.submission_response_json,
    amountOut: optionalStoredBigint(row.amount_out, `swap attempt ${row.id} output amount`),
    confirmedLedger: optionalStoredBigint(
      row.confirmed_ledger,
      `swap attempt ${row.id} confirmed ledger`,
    ),
    errorClassification: row.error_classification,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function cyclePlanFromJson(value: string): RedemptionCyclePlan {
  const raw = jsonObject(value, "persisted redemption cycle plan");
  const maxIterations = redemptionIterations.optional().parse(raw.maxIterations);
  const plannedAt = stringField(raw, "plannedAt", "persisted redemption cycle plan");
  if (!Number.isFinite(Date.parse(plannedAt))) {
    throw new Error("persisted redemption cycle plan.plannedAt is invalid");
  }
  const sizing = raw.sizing === undefined ? undefined : sizingEvidenceSchema.parse(raw.sizing);
  if (sizing && sizing.selectedAmount !== String(raw.redemptionAmount))
    throw new Error("persisted sizing selection does not match cycle amount");
  return {
    ...(sizing ? { sizing } : {}),
    ...(maxIterations === undefined ? {} : { maxIterations }),
    redemptionAmount: bigintField(raw, "redemptionAmount", "persisted redemption cycle plan"),
    settlementInput: bigintField(raw, "settlementInput", "persisted redemption cycle plan"),
    expectedCollateral: bigintField(raw, "expectedCollateral", "persisted redemption cycle plan"),
    buyQuote: quoteFromUnknown(raw.buyQuote, "persisted redemption cycle plan.buyQuote"),
    initialSellQuote: quoteFromUnknown(
      raw.initialSellQuote,
      "persisted redemption cycle plan.initialSellQuote",
    ),
    activeSellQuote: raw.activeSellQuote
      ? quoteFromUnknown(raw.activeSellQuote, "persisted redemption cycle plan.activeSellQuote")
      : null,
    maximumFeeReserveSettlement: bigintField(
      raw,
      "maximumFeeReserveSettlement",
      "persisted redemption cycle plan",
    ),
    worstCaseSettlementOutput: bigintField(
      raw,
      "worstCaseSettlementOutput",
      "persisted redemption cycle plan",
    ),
    worstCaseProfit: bigintField(raw, "worstCaseProfit", "persisted redemption cycle plan", true),
    plannedAt,
  };
}

function cycleResultFromJson(value: string | null): RedemptionCycleResult | null {
  if (!value) return null;
  const raw = jsonObject(value, "persisted redemption cycle result");
  return {
    boughtStarUsd: bigintField(raw, "boughtStarUsd", "persisted redemption cycle result"),
    redeemedStarUsd: bigintField(raw, "redeemedStarUsd", "persisted redemption cycle result"),
    collateralReceived: bigintField(raw, "collateralReceived", "persisted redemption cycle result"),
    settlementReceived: bigintField(raw, "settlementReceived", "persisted redemption cycle result"),
    maximumFeeBudgetStroops: bigintAliasField(
      raw,
      "maximumFeeBudgetStroops",
      "totalFeeStroops",
      "persisted redemption cycle result",
    ),
    maximumFeeBudgetCostSettlement: bigintAliasField(
      raw,
      "maximumFeeBudgetCostSettlement",
      "feeCostSettlement",
      "persisted redemption cycle result",
    ),
    grossSettlementProfit: bigintAliasField(
      raw,
      "grossSettlementProfit",
      "realizedProfitBeforeFees",
      "persisted redemption cycle result",
      true,
    ),
    conservativeProfitAfterMaximumFees: bigintAliasField(
      raw,
      "conservativeProfitAfterMaximumFees",
      "realizedProfitAfterFees",
      "persisted redemption cycle result",
      true,
    ),
    actualFeeStroops: optionalBigintField(
      raw,
      "actualFeeStroops",
      "persisted redemption cycle result",
    ),
    estimatedActualFeeCostSettlement: optionalBigintField(
      raw,
      "estimatedActualFeeCostSettlement",
      "persisted redemption cycle result",
    ),
    estimatedNetProfitAfterActualFees: optionalBigintField(
      raw,
      "estimatedNetProfitAfterActualFees",
      "persisted redemption cycle result",
      true,
    ),
  };
}

function mapCycle(row: CycleRow): RedemptionCycle {
  if (!REDEMPTION_CYCLE_STATES.includes(row.state)) {
    throw new Error(`redemption cycle ${row.id} has invalid state ${row.state}`);
  }
  assertCompletionInvariant(
    `redemption cycle ${row.id}`,
    isTerminalCycleState(row.state),
    row.completed_at,
  );
  const result = cycleResultFromJson(row.result_json);
  if (row.state === "Confirmed" && !result) {
    throw new Error(`confirmed redemption cycle ${row.id} has no persisted result`);
  }
  assertStoredTimestamp(row.created_at, `redemption cycle ${row.id} creation time`);
  assertStoredTimestamp(row.updated_at, `redemption cycle ${row.id} update time`);
  return {
    id: row.id,
    networkFingerprint: row.network_fingerprint,
    sourceAccount: row.source_account,
    state: row.state,
    plan: cyclePlanFromJson(row.plan_json),
    buyAttemptId: row.buy_attempt_id,
    redemptionAttemptId: row.redemption_attempt_id,
    sellAttemptId: row.sell_attempt_id,
    result,
    errorClassification: row.error_classification,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function mapAttempt(row: AttemptRow): RedemptionAttempt {
  if (!REDEMPTION_ATTEMPT_STATES.includes(row.state)) {
    throw new Error(`redemption attempt ${row.id} has invalid state ${row.state}`);
  }
  assertCompletionInvariant(
    `redemption attempt ${row.id}`,
    isTerminalRedemptionState(row.state),
    row.completed_at,
  );
  const result = resultFromJson(row.result_json);
  if (row.state === "Confirmed" && !result) {
    throw new Error(`confirmed redemption attempt ${row.id} has no persisted result`);
  }
  const totalFee = optionalStoredBigint(row.total_fee, `redemption attempt ${row.id} total fee`);
  const actualFeeStroops = optionalStoredBigint(
    row.actual_fee_stroops,
    `redemption attempt ${row.id} actual fee`,
  );
  if (actualFeeStroops !== null && totalFee !== null && actualFeeStroops > totalFee) {
    throw new Error(`redemption attempt ${row.id} actual fee exceeds its persisted fee budget`);
  }
  const amount = storedBigint(row.amount, `redemption attempt ${row.id} amount`);
  if (amount === 0n) throw new Error(`redemption attempt ${row.id} amount must be positive`);
  const maximumFee = storedBigint(row.maximum_fee, `redemption attempt ${row.id} maximum fee`);
  jsonObject(row.preflight_json, `redemption attempt ${row.id} preflight`);
  assertStoredTimestamp(row.created_at, `redemption attempt ${row.id} creation time`);
  assertStoredTimestamp(row.updated_at, `redemption attempt ${row.id} update time`);
  return {
    id: row.id,
    networkFingerprint: row.network_fingerprint,
    sourceAccount: row.source_account,
    amount,
    maximumFee,
    state: row.state,
    preflightJson: row.preflight_json,
    simulationLedger: optionalStoredBigint(
      row.simulation_ledger,
      `redemption attempt ${row.id} simulation ledger`,
    ),
    simulationResultJson: row.simulation_result_json,
    signedEnvelopeXdr: row.signed_envelope_xdr,
    transactionHash: row.transaction_hash,
    sourceSequence: optionalStoredBigint(
      row.source_sequence,
      `redemption attempt ${row.id} source sequence`,
    ),
    maxTime: optionalStoredBigint(row.max_time, `redemption attempt ${row.id} maximum time`),
    totalFee,
    actualFeeStroops,
    sendStartedAt: row.send_started_at,
    submissionStatus: row.submission_status,
    submissionResponseJson: row.submission_response_json,
    result,
    confirmedLedger: optionalStoredBigint(
      row.confirmed_ledger,
      `redemption attempt ${row.id} confirmed ledger`,
    ),
    errorClassification: row.error_classification,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

const PATCH_COLUMNS: Record<keyof RedemptionAttemptPatch, string> = {
  simulationLedger: "simulation_ledger",
  simulationResultJson: "simulation_result_json",
  signedEnvelopeXdr: "signed_envelope_xdr",
  transactionHash: "transaction_hash",
  sourceSequence: "source_sequence",
  maxTime: "max_time",
  totalFee: "total_fee",
  actualFeeStroops: "actual_fee_stroops",
  sendStartedAt: "send_started_at",
  submissionStatus: "submission_status",
  submissionResponseJson: "submission_response_json",
  result: "result_json",
  confirmedLedger: "confirmed_ledger",
  errorClassification: "error_classification",
  errorMessage: "error_message",
};

const SWAP_PATCH_COLUMNS: Record<keyof SwapAttemptPatch, string> = {
  simulationLedger: "simulation_ledger",
  simulationResultJson: "simulation_result_json",
  signedEnvelopeXdr: "signed_envelope_xdr",
  transactionHash: "transaction_hash",
  sourceSequence: "source_sequence",
  maxTime: "max_time",
  totalFee: "total_fee",
  actualFeeStroops: "actual_fee_stroops",
  sendStartedAt: "send_started_at",
  submissionStatus: "submission_status",
  submissionResponseJson: "submission_response_json",
  amountOut: "amount_out",
  confirmedLedger: "confirmed_ledger",
  errorClassification: "error_classification",
  errorMessage: "error_message",
};

const CYCLE_PATCH_COLUMNS: Record<keyof RedemptionCyclePatch, string> = {
  plan: "plan_json",
  result: "result_json",
  errorClassification: "error_classification",
  errorMessage: "error_message",
};

const REQUIRED_TABLES = [
  "redemption_attempts",
  "redemption_swap_attempts",
  "redemption_cycles",
  "redemption_control",
  "redemption_cycle_reconciliations",
] as const;

function verifyDatabaseIntegrity(db: Database.Database): RedemptionDatabaseIntegrityReport {
  const integrityRows = db.pragma("integrity_check") as Array<Record<string, unknown>>;
  if (
    integrityRows.length !== 1 ||
    !integrityRows[0] ||
    Object.values(integrityRows[0])[0] !== "ok"
  ) {
    throw new Error("redemption database failed SQLite integrity_check");
  }
  const foreignKeyRows = db.pragma("foreign_key_check") as Array<Record<string, unknown>>;
  if (foreignKeyRows.length > 0) {
    throw new Error("redemption database failed foreign_key_check");
  }
  const tables = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name),
  );
  for (const table of REQUIRED_TABLES) {
    if (!tables.has(table)) throw new Error(`redemption database is missing table ${table}`);
  }

  const attempts = db.prepare("SELECT * FROM redemption_attempts").all() as AttemptRow[];
  const swapAttempts = db
    .prepare("SELECT * FROM redemption_swap_attempts")
    .all() as SwapAttemptRow[];
  const cycles = db.prepare("SELECT * FROM redemption_cycles").all() as CycleRow[];
  const reconciliations = db
    .prepare("SELECT * FROM redemption_cycle_reconciliations")
    .all() as CycleReconciliationRow[];
  for (const row of attempts) mapAttempt(row);
  for (const row of swapAttempts) mapSwapAttempt(row);
  for (const row of cycles) mapCycle(row);
  for (const row of reconciliations) mapCycleReconciliation(row);

  const attemptsById = new Map(attempts.map((row) => [row.id, row]));
  const swapsById = new Map(swapAttempts.map((row) => [row.id, row]));
  const cyclesById = new Map(cycles.map((row) => [row.id, row]));
  for (const cycle of cycles) {
    if (
      cycle.buy_attempt_id !== `${cycle.id}:buy` ||
      cycle.redemption_attempt_id !== `${cycle.id}:redeem` ||
      cycle.sell_attempt_id !== `${cycle.id}:sell`
    ) {
      throw new Error(`redemption cycle ${cycle.id} has invalid deterministic leg IDs`);
    }
    const buy = swapsById.get(cycle.buy_attempt_id);
    const redemption = attemptsById.get(cycle.redemption_attempt_id);
    const sell = swapsById.get(cycle.sell_attempt_id);
    for (const [label, swap, expectedLeg] of [
      ["buy", buy, "buy-star-usd"],
      ["sell", sell, "sell-collateral"],
    ] as const) {
      if (
        swap &&
        (swap.cycle_id !== cycle.id ||
          swap.network_fingerprint !== cycle.network_fingerprint ||
          swap.source_account !== cycle.source_account ||
          swap.leg !== expectedLeg)
      ) {
        throw new Error(`redemption cycle ${cycle.id} has inconsistent ${label} attempt linkage`);
      }
    }
    if (
      redemption &&
      (redemption.network_fingerprint !== cycle.network_fingerprint ||
        redemption.source_account !== cycle.source_account)
    ) {
      throw new Error(`redemption cycle ${cycle.id} has inconsistent redemption attempt linkage`);
    }
  }
  for (const swap of swapAttempts) {
    const cycle = cyclesById.get(swap.cycle_id);
    if (!cycle || (swap.id !== cycle.buy_attempt_id && swap.id !== cycle.sell_attempt_id)) {
      throw new Error(`swap attempt ${swap.id} does not belong to its persisted cycle`);
    }
  }
  for (const reconciliation of reconciliations) {
    const cycle = cyclesById.get(reconciliation.cycle_id);
    if (
      !cycle ||
      reconciliation.network_fingerprint !== cycle.network_fingerprint ||
      reconciliation.source_account !== cycle.source_account
    ) {
      throw new Error(`cycle reconciliation ${reconciliation.id} has inconsistent cycle linkage`);
    }
  }

  const controls = db.prepare("SELECT * FROM redemption_control").all() as Array<
    ControlRow & { id: number }
  >;
  if (controls.length !== 1 || controls[0]?.id !== 1) {
    throw new Error("redemption database must contain exactly one control row");
  }
  const control = controls[0];
  if (!control || ![0, 1].includes(control.paused) || ![0, 1].includes(control.approval_pending)) {
    throw new Error("redemption database control flags are invalid");
  }
  if (!Number.isFinite(Date.parse(control.updated_at))) {
    throw new Error("redemption database control update time is invalid");
  }
  if (
    control.approval_pending === 1 &&
    (control.paused === 1 ||
      !control.approval_scope ||
      !control.approval_expires_at ||
      !Number.isFinite(Date.parse(control.approval_expires_at)))
  ) {
    throw new Error("redemption database pending approval metadata is invalid");
  }
  if (
    control.approval_pending === 0 &&
    (control.approval_scope !== null || control.approval_expires_at !== null)
  ) {
    throw new Error("redemption database inactive approval metadata is inconsistent");
  }

  return {
    integrity: "ok",
    attempts: attempts.length,
    swapAttempts: swapAttempts.length,
    cycles: cycles.length,
    reconciliations: reconciliations.length,
    controlRows: controls.length,
  };
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolvePromise);
  });
  return hash.digest("hex");
}

async function databaseCopyReport(path: string): Promise<RedemptionDatabaseCopyReport> {
  const absolutePath = resolve(path);
  const integrity = RedemptionSqliteStore.verifyFile(absolutePath);
  return {
    ...integrity,
    path: absolutePath,
    bytes: statSync(absolutePath).size,
    sha256: await fileSha256(absolutePath),
  };
}

export class RedemptionSqliteStore {
  readonly #db: Database.Database;
  readonly #path: string;

  constructor(path: string) {
    this.#path = resolve(path);
    mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
    if (existsSync(this.#path)) {
      const file = lstatSync(this.#path);
      if (file.isSymbolicLink() || !file.isFile()) {
        throw new Error("redemption database path must be a regular file, not a symbolic link");
      }
    }
    this.#db = new Database(this.#path);
    chmodSync(this.#path, 0o600);
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("synchronous = FULL");
    this.#db.pragma("busy_timeout = 5000");
    this.#db.pragma("foreign_keys = ON");
    this.#db.exec(MIGRATION);
    const attemptColumns = this.#db.pragma("table_info(redemption_attempts)") as Array<{
      name: string;
    }>;
    if (!attemptColumns.some((column) => column.name === "actual_fee_stroops")) {
      this.#db.exec("ALTER TABLE redemption_attempts ADD COLUMN actual_fee_stroops TEXT");
    }
    const swapColumns = this.#db.pragma("table_info(redemption_swap_attempts)") as Array<{
      name: string;
    }>;
    if (!swapColumns.some((column) => column.name === "actual_fee_stroops")) {
      this.#db.exec("ALTER TABLE redemption_swap_attempts ADD COLUMN actual_fee_stroops TEXT");
    }
    const controlColumns = this.#db.pragma("table_info(redemption_control)") as Array<{
      name: string;
    }>;
    if (!controlColumns.some((column) => column.name === "approval_expires_at")) {
      this.#db.exec("ALTER TABLE redemption_control ADD COLUMN approval_expires_at TEXT");
    }
    if (!controlColumns.some((column) => column.name === "approval_scope")) {
      this.#db.exec("ALTER TABLE redemption_control ADD COLUMN approval_scope TEXT");
    }
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO redemption_control(
          id, paused, approval_pending, approval_expires_at, approval_scope, updated_at
        ) VALUES (1, 1, 0, NULL, NULL, ?)`,
      )
      .run(new Date().toISOString());
    this.#db
      .prepare(
        `UPDATE redemption_control
         SET approval_pending = 0, approval_expires_at = NULL, approval_scope = NULL,
             updated_at = ?
         WHERE id = 1 AND approval_pending = 1
           AND (paused = 1 OR approval_expires_at IS NULL OR approval_scope IS NULL)`,
      )
      .run(new Date().toISOString());
  }

  verifyIntegrity(): RedemptionDatabaseIntegrityReport {
    return verifyDatabaseIntegrity(this.#db);
  }

  static verifyFile(path: string): RedemptionDatabaseIntegrityReport {
    return verifyDatabaseFile(
      path,
      "redemption",
      (database) => verifyDatabaseIntegrity(database),
      true,
    );
  }

  async backup(destination: string): Promise<RedemptionDatabaseCopyReport> {
    return backupDatabase(
      this.#db,
      this.#path,
      destination,
      "redemption",
      () => this.verifyIntegrity(),
      databaseCopyReport,
    );
  }

  static async restoreVerifiedBackup(
    source: string,
    destination: string,
  ): Promise<RedemptionDatabaseCopyReport> {
    return restoreDatabase(source, destination, "redemption", databaseCopyReport);
  }

  create(input: {
    id: string;
    networkFingerprint: string;
    sourceAccount: string;
    amount: bigint;
    maximumFee: bigint;
    preflight: unknown;
  }): RedemptionAttempt {
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO redemption_attempts(
          id, network_fingerprint, source_account, amount, maximum_fee, state,
          preflight_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'Created', ?, ?, ?)`,
      )
      .run(
        input.id,
        input.networkFingerprint,
        input.sourceAccount,
        input.amount.toString(),
        input.maximumFee.toString(),
        safeJson(input.preflight),
        now,
        now,
      );
    const created = this.get(input.id);
    if (!created) throw new Error(`failed to persist redemption attempt ${input.id}`);
    return created;
  }

  get(id: string): RedemptionAttempt | null {
    const row = this.#db.prepare("SELECT * FROM redemption_attempts WHERE id = ?").get(id) as
      | AttemptRow
      | undefined;
    return row ? mapAttempt(row) : null;
  }

  listActive(networkFingerprint: string, sourceAccount: string): RedemptionAttempt[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM redemption_attempts
         WHERE network_fingerprint = ? AND source_account = ?
           AND completed_at IS NULL
         ORDER BY created_at`,
      )
      .all(networkFingerprint, sourceAccount) as AttemptRow[];
    return rows.map(mapAttempt).filter((attempt) => !isTerminalRedemptionState(attempt.state));
  }

  listRecent(networkFingerprint: string, sourceAccount: string, limit = 20): RedemptionAttempt[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError("redemption attempt limit must be between 1 and 100");
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM redemption_attempts
         WHERE network_fingerprint = ? AND source_account = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(networkFingerprint, sourceAccount, limit) as AttemptRow[];
    return rows.map(mapAttempt);
  }

  latestConfirmed(networkFingerprint: string, sourceAccount: string): RedemptionAttempt | null {
    const rows = this.#db
      .prepare(
        `SELECT * FROM redemption_attempts
         WHERE network_fingerprint = ? AND source_account = ? AND state = 'Confirmed'
         ORDER BY completed_at DESC`,
      )
      .all(networkFingerprint, sourceAccount) as AttemptRow[];
    return (
      rows
        .map(mapAttempt)
        .find((attempt) => attempt.result !== null && attempt.result.redeemedDebt > 0n) ?? null
    );
  }

  createSwap(input: {
    id: string;
    cycleId: string;
    networkFingerprint: string;
    sourceAccount: string;
    quote: SwapQuote;
  }): SwapAttempt {
    const cycle = this.getCycle(input.cycleId);
    if (!cycle) throw new Error(`swap attempt references unknown cycle ${input.cycleId}`);
    if (
      cycle.networkFingerprint !== input.networkFingerprint ||
      cycle.sourceAccount !== input.sourceAccount
    ) {
      throw new Error("swap attempt network or source does not match its parent cycle");
    }
    const expectedAttemptId =
      input.quote.leg === "buy-star-usd" ? cycle.buyAttemptId : cycle.sellAttemptId;
    if (input.id !== expectedAttemptId) {
      throw new Error(`swap attempt ID must equal deterministic cycle leg ID ${expectedAttemptId}`);
    }
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO redemption_swap_attempts(
          id, cycle_id, network_fingerprint, source_account, leg, state, quote_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'Created', ?, ?, ?)`,
      )
      .run(
        input.id,
        input.cycleId,
        input.networkFingerprint,
        input.sourceAccount,
        input.quote.leg,
        safeJson(input.quote),
        now,
        now,
      );
    const created = this.getSwap(input.id);
    if (!created) throw new Error(`failed to persist swap attempt ${input.id}`);
    return created;
  }

  getSwap(id: string): SwapAttempt | null {
    const row = this.#db.prepare("SELECT * FROM redemption_swap_attempts WHERE id = ?").get(id) as
      | SwapAttemptRow
      | undefined;
    return row ? mapSwapAttempt(row) : null;
  }

  listActiveSwaps(networkFingerprint: string, sourceAccount: string): SwapAttempt[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM redemption_swap_attempts
         WHERE network_fingerprint = ? AND source_account = ? AND completed_at IS NULL
         ORDER BY created_at`,
      )
      .all(networkFingerprint, sourceAccount) as SwapAttemptRow[];
    return rows.map(mapSwapAttempt).filter((attempt) => !isTerminalSwapState(attempt.state));
  }

  listRecentSwaps(networkFingerprint: string, sourceAccount: string, limit = 20): SwapAttempt[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError("swap attempt limit must be between 1 and 100");
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM redemption_swap_attempts
         WHERE network_fingerprint = ? AND source_account = ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(networkFingerprint, sourceAccount, limit) as SwapAttemptRow[];
    return rows.map(mapSwapAttempt);
  }

  transitionSwap(id: string, state: SwapAttemptState, patch: SwapAttemptPatch = {}): SwapAttempt {
    return this.#db.transaction(() => {
      const current = this.getSwap(id);
      if (!current) throw new Error(`unknown swap attempt ${id}`);
      assertSwapTransition(current.state, state);
      if (
        patch.actualFeeStroops !== undefined &&
        patch.actualFeeStroops !== null &&
        (patch.actualFeeStroops < 0n ||
          (current.totalFee !== null && patch.actualFeeStroops > current.totalFee))
      ) {
        throw new Error("actual swap fee must be non-negative and within its persisted fee budget");
      }
      const assignments = ["state = ?", "updated_at = ?"];
      const values: unknown[] = [state, new Date().toISOString()];
      for (const [key, value] of Object.entries(patch) as Array<
        [keyof SwapAttemptPatch, SwapAttemptPatch[keyof SwapAttemptPatch]]
      >) {
        assignments.push(`${SWAP_PATCH_COLUMNS[key]} = ?`);
        values.push(typeof value === "bigint" ? value.toString() : value);
      }
      if (isTerminalSwapState(state)) {
        assignments.push("completed_at = ?");
        values.push(new Date().toISOString());
      }
      values.push(id);
      this.#db
        .prepare(`UPDATE redemption_swap_attempts SET ${assignments.join(", ")} WHERE id = ?`)
        .run(...values);
      const updated = this.getSwap(id);
      if (!updated) throw new Error(`swap attempt ${id} disappeared after update`);
      return updated;
    })();
  }

  createCycle(input: {
    id: string;
    networkFingerprint: string;
    sourceAccount: string;
    plan: RedemptionCyclePlan;
  }): RedemptionCycle {
    const now = new Date().toISOString();
    const buyAttemptId = `${input.id}:buy`;
    const redemptionAttemptId = `${input.id}:redeem`;
    const sellAttemptId = `${input.id}:sell`;
    this.#db
      .prepare(
        `INSERT INTO redemption_cycles(
          id, network_fingerprint, source_account, state, plan_json,
          buy_attempt_id, redemption_attempt_id, sell_attempt_id, created_at, updated_at
        ) VALUES (?, ?, ?, 'Created', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.networkFingerprint,
        input.sourceAccount,
        safeJson(input.plan),
        buyAttemptId,
        redemptionAttemptId,
        sellAttemptId,
        now,
        now,
      );
    const created = this.getCycle(input.id);
    if (!created) throw new Error(`failed to persist redemption cycle ${input.id}`);
    return created;
  }

  getCycle(id: string): RedemptionCycle | null {
    const row = this.#db.prepare("SELECT * FROM redemption_cycles WHERE id = ?").get(id) as
      | CycleRow
      | undefined;
    return row ? mapCycle(row) : null;
  }

  listActiveCycles(networkFingerprint: string, sourceAccount: string): RedemptionCycle[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM redemption_cycles
         WHERE network_fingerprint = ? AND source_account = ? AND completed_at IS NULL
         ORDER BY created_at`,
      )
      .all(networkFingerprint, sourceAccount) as CycleRow[];
    return rows.map(mapCycle).filter((cycle) => !isTerminalCycleState(cycle.state));
  }

  listRecentCycles(
    networkFingerprint: string,
    sourceAccount: string,
    limit = 20,
  ): RedemptionCycle[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError("redemption cycle limit must be between 1 and 100");
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM redemption_cycles
         WHERE network_fingerprint = ? AND source_account = ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(networkFingerprint, sourceAccount, limit) as CycleRow[];
    return rows.map(mapCycle);
  }

  // Count every cycle with a potentially committed buy in the rolling window, including
  // failed/manual outcomes. Never reset the budget by restarting or by recording new quotes.
  cycleSpendSince(source: string, since: string, excludeId?: string): bigint {
    const rows = this.#db
      .prepare(`SELECT c.* FROM redemption_cycles c
      JOIN redemption_swap_attempts b ON b.id = c.buy_attempt_id
      WHERE c.source_account = ?
        AND COALESCE(b.send_started_at, b.created_at) >= ? AND c.id != ?
        AND b.transaction_hash IS NOT NULL`)
      .all(source, since, excludeId ?? "") as CycleRow[];
    return rows.reduce((sum, row) => sum + mapCycle(row).plan.settlementInput, 0n);
  }

  latestConfirmedCycle(networkFingerprint: string, sourceAccount: string): RedemptionCycle | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM redemption_cycles
         WHERE network_fingerprint = ? AND source_account = ? AND state = 'Confirmed'
         ORDER BY completed_at DESC
         LIMIT 1`,
      )
      .get(networkFingerprint, sourceAccount) as CycleRow | undefined;
    return row ? mapCycle(row) : null;
  }

  latestManualInterventionCycle(
    networkFingerprint: string,
    sourceAccount: string,
  ): RedemptionCycle | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM redemption_cycles
         WHERE network_fingerprint = ? AND source_account = ? AND state = 'ManualIntervention'
           AND NOT EXISTS (
             SELECT 1 FROM redemption_cycle_reconciliations reconciliation
             WHERE reconciliation.cycle_id = redemption_cycles.id
               AND reconciliation.releases_exposure = 1
           )
         ORDER BY completed_at DESC
         LIMIT 1`,
      )
      .get(networkFingerprint, sourceAccount) as CycleRow | undefined;
    return row ? mapCycle(row) : null;
  }

  appendCycleReconciliation(input: {
    id: string;
    cycleId: string;
    operatorId: string;
    note: string;
    outcome: CycleReconciliationOutcome;
    evidence: CycleReconciliationEvidence;
  }): CycleReconciliation {
    if (!/^[A-Za-z0-9._@-]{3,128}$/.test(input.operatorId)) {
      throw new Error("cycle reconciliation operator ID is invalid");
    }
    const note = input.note.trim();
    if (note.length < 20 || note.length > 2_000) {
      throw new Error("cycle reconciliation note must contain 20 to 2000 characters");
    }
    if (!CYCLE_RECONCILIATION_OUTCOMES.includes(input.outcome)) {
      throw new Error("cycle reconciliation outcome is invalid");
    }
    return this.#db.transaction(() => {
      const cycle = this.getCycle(input.cycleId);
      if (!cycle) throw new Error(`unknown redemption cycle ${input.cycleId}`);
      if (cycle.state !== "ManualIntervention") {
        throw new Error("only a ManualIntervention cycle can be reconciled for exposure release");
      }
      if (
        input.evidence.buy.attemptId !== cycle.buyAttemptId ||
        input.evidence.redemption.attemptId !== cycle.redemptionAttemptId ||
        input.evidence.sell.attemptId !== cycle.sellAttemptId
      ) {
        throw new Error("cycle reconciliation evidence references an unexpected leg attempt");
      }
      const buyAttempt = this.getSwap(cycle.buyAttemptId);
      const redemptionAttempt = this.get(cycle.redemptionAttemptId);
      const sellAttempt = this.getSwap(cycle.sellAttemptId);
      assertLegAuditMatchesAttempt("buy", input.evidence.buy, buyAttempt);
      assertLegAuditMatchesAttempt("redemption", input.evidence.redemption, redemptionAttempt);
      assertLegAuditMatchesAttempt("sell", input.evidence.sell, sellAttempt);
      if (
        [
          input.evidence.balances.settlement,
          input.evidence.balances.starUsd,
          input.evidence.balances.collateral,
          input.evidence.balances.native,
        ].some((balance) => balance < 0n)
      ) {
        throw new Error("cycle reconciliation balances cannot be negative");
      }
      assertDerivedCycleEvidence(input.evidence, buyAttempt, redemptionAttempt, sellAttempt);
      const existingRecords = this.listCycleReconciliations(cycle.id);
      if (existingRecords.some((record) => record.releasesExposure)) {
        throw new Error("cycle exposure has already been released by a verified reconciliation");
      }
      const legsConclusive =
        input.evidence.buy.conclusive &&
        input.evidence.redemption.conclusive &&
        input.evidence.sell.conclusive;
      if (input.evidence.allLegsConclusive !== legsConclusive) {
        throw new Error("cycle reconciliation has inconsistent leg-conclusion evidence");
      }
      const exactFee = [input.evidence.buy, input.evidence.redemption, input.evidence.sell]
        .map((leg) => leg.transaction?.actualFeeStroops ?? 0n)
        .reduce((sum, fee) => sum + fee, 0n);
      if (input.evidence.actualFeeStroops !== exactFee) {
        throw new Error("cycle reconciliation charged-fee total does not match its leg evidence");
      }
      const neutralization = input.evidence.neutralization;
      let neutralizationVerified = false;
      if (neutralization) {
        const checkpoint = [...existingRecords]
          .reverse()
          .find((record) => record.outcome === "VerifiedExposed");
        if (
          !checkpoint ||
          checkpoint.id !== neutralization.checkpointReconciliationId ||
          checkpoint.outcome !== "VerifiedExposed" ||
          checkpoint.evidence.residualStarUsd === null ||
          checkpoint.evidence.residualCollateral === null
        ) {
          throw new Error("neutralization must reference the latest verified-exposed checkpoint");
        }
        if (
          !legsConclusive ||
          input.evidence.issues.length !== 0 ||
          input.evidence.actualFeeStroops !== checkpoint.evidence.actualFeeStroops ||
          safeJson(input.evidence.buy) !== safeJson(checkpoint.evidence.buy) ||
          safeJson(input.evidence.redemption) !== safeJson(checkpoint.evidence.redemption) ||
          safeJson(input.evidence.sell) !== safeJson(checkpoint.evidence.sell)
        ) {
          throw new Error("neutralization changed or invalidated its original leg evidence");
        }
        const expectedStarUsdRemoved =
          checkpoint.evidence.balances.starUsd - input.evidence.balances.starUsd;
        const expectedCollateralRemoved =
          checkpoint.evidence.balances.collateral - input.evidence.balances.collateral;
        const expectedSettlementChange =
          input.evidence.balances.settlement - checkpoint.evidence.balances.settlement;
        if (
          neutralization.starUsdRemoved !== expectedStarUsdRemoved ||
          neutralization.collateralRemoved !== expectedCollateralRemoved ||
          neutralization.settlementChange !== expectedSettlementChange
        ) {
          throw new Error("neutralization balance deltas do not match its checkpoint");
        }
        const hashes = new Set<string>();
        let starUsdTransferred = 0n;
        let collateralTransferred = 0n;
        let externalActualFeeStroops = 0n;
        for (const transaction of neutralization.externalTransactions) {
          if (
            transaction.status !== "SUCCESS" ||
            transaction.sourceAccount !== cycle.sourceAccount ||
            transaction.feeBump ||
            transaction.createdAt === null ||
            Date.parse(transaction.createdAt) < Date.parse(checkpoint.createdAt) ||
            hashes.has(transaction.transactionHash)
          ) {
            throw new Error("neutralization contains invalid external transaction evidence");
          }
          hashes.add(transaction.transactionHash);
          if (transaction.actualFeeStroops === null) {
            throw new Error("neutralization transaction is missing charged-fee evidence");
          }
          externalActualFeeStroops += transaction.actualFeeStroops;
          for (const transfer of transaction.tokenTransfers) {
            if (transfer.from !== cycle.sourceAccount) continue;
            if (transfer.tokenContract === cycle.plan.buyQuote.outputToken) {
              starUsdTransferred += transfer.amount;
            }
            if (transfer.tokenContract === cycle.plan.initialSellQuote.inputToken) {
              collateralTransferred += transfer.amount;
            }
          }
        }
        neutralizationVerified =
          neutralization.externalActualFeeStroops === externalActualFeeStroops &&
          neutralization.starUsdRemoved >= checkpoint.evidence.residualStarUsd &&
          neutralization.collateralRemoved >= checkpoint.evidence.residualCollateral &&
          starUsdTransferred >= checkpoint.evidence.residualStarUsd &&
          collateralTransferred >= checkpoint.evidence.residualCollateral &&
          input.evidence.residualStarUsd === 0n &&
          input.evidence.residualCollateral === 0n;
        if (!neutralizationVerified) {
          throw new Error("external transaction and balance evidence does not neutralize exposure");
        }
      }
      const fullyDerived =
        legsConclusive &&
        input.evidence.issues.length === 0 &&
        input.evidence.residualStarUsd !== null &&
        input.evidence.residualCollateral !== null;
      const expectedOutcome = neutralizationVerified
        ? "VerifiedNeutralized"
        : fullyDerived
          ? input.evidence.residualStarUsd === 0n && input.evidence.residualCollateral === 0n
            ? "VerifiedClosed"
            : "VerifiedExposed"
          : "Unresolved";
      if (input.outcome !== expectedOutcome) {
        throw new Error(`cycle reconciliation outcome must be ${expectedOutcome}`);
      }
      const releasesExposure =
        expectedOutcome === "VerifiedClosed" || expectedOutcome === "VerifiedNeutralized";
      const now = new Date().toISOString();
      this.#db
        .prepare(
          `INSERT INTO redemption_cycle_reconciliations(
             id, cycle_id, network_fingerprint, source_account, outcome,
             releases_exposure, operator_id, note, evidence_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          cycle.id,
          cycle.networkFingerprint,
          cycle.sourceAccount,
          input.outcome,
          releasesExposure ? 1 : 0,
          input.operatorId,
          note,
          safeJson(input.evidence),
          now,
        );
      const created = this.getCycleReconciliation(input.id);
      if (!created) throw new Error(`failed to persist cycle reconciliation ${input.id}`);
      return created;
    })();
  }

  getCycleReconciliation(id: string): CycleReconciliation | null {
    const row = this.#db
      .prepare("SELECT * FROM redemption_cycle_reconciliations WHERE id = ?")
      .get(id) as CycleReconciliationRow | undefined;
    return row ? mapCycleReconciliation(row) : null;
  }

  listCycleReconciliations(cycleId: string): CycleReconciliation[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM redemption_cycle_reconciliations
         WHERE cycle_id = ? ORDER BY created_at, rowid`,
      )
      .all(cycleId) as CycleReconciliationRow[];
    return rows.map(mapCycleReconciliation);
  }

  recordRedemptionActualFee(id: string, actualFeeStroops: bigint): RedemptionAttempt {
    if (actualFeeStroops < 0n) throw new RangeError("actual redemption fee cannot be negative");
    return this.#db.transaction(() => {
      const attempt = this.get(id);
      if (!attempt?.transactionHash || !["Confirmed", "Failed"].includes(attempt.state)) {
        throw new Error("actual redemption fee requires a conclusive on-chain attempt");
      }
      if (attempt.totalFee !== null && actualFeeStroops > attempt.totalFee) {
        throw new Error("actual redemption fee exceeds its persisted transaction fee budget");
      }
      if (attempt.actualFeeStroops !== null && attempt.actualFeeStroops !== actualFeeStroops) {
        throw new Error("actual redemption fee conflicts with persisted evidence");
      }
      this.#db
        .prepare(
          "UPDATE redemption_attempts SET actual_fee_stroops = ?, updated_at = ? WHERE id = ?",
        )
        .run(actualFeeStroops.toString(), new Date().toISOString(), id);
      const updated = this.get(id);
      if (!updated) throw new Error(`redemption attempt ${id} disappeared after fee audit`);
      return updated;
    })();
  }

  recordSwapActualFee(id: string, actualFeeStroops: bigint): SwapAttempt {
    if (actualFeeStroops < 0n) throw new RangeError("actual swap fee cannot be negative");
    return this.#db.transaction(() => {
      const attempt = this.getSwap(id);
      if (!attempt?.transactionHash || !["Confirmed", "Failed"].includes(attempt.state)) {
        throw new Error("actual swap fee requires a conclusive on-chain attempt");
      }
      if (attempt.totalFee !== null && actualFeeStroops > attempt.totalFee) {
        throw new Error("actual swap fee exceeds its persisted transaction fee budget");
      }
      if (attempt.actualFeeStroops !== null && attempt.actualFeeStroops !== actualFeeStroops) {
        throw new Error("actual swap fee conflicts with persisted evidence");
      }
      this.#db
        .prepare(
          "UPDATE redemption_swap_attempts SET actual_fee_stroops = ?, updated_at = ? WHERE id = ?",
        )
        .run(actualFeeStroops.toString(), new Date().toISOString(), id);
      const updated = this.getSwap(id);
      if (!updated) throw new Error(`swap attempt ${id} disappeared after fee audit`);
      return updated;
    })();
  }

  transitionCycle(
    id: string,
    state: RedemptionCycleState,
    patch: RedemptionCyclePatch = {},
  ): RedemptionCycle {
    return this.#db.transaction(() => {
      const current = this.getCycle(id);
      if (!current) throw new Error(`unknown redemption cycle ${id}`);
      assertCycleTransition(current.state, state);
      const assignments = ["state = ?", "updated_at = ?"];
      const values: unknown[] = [state, new Date().toISOString()];
      for (const [key, value] of Object.entries(patch) as Array<
        [keyof RedemptionCyclePatch, RedemptionCyclePatch[keyof RedemptionCyclePatch]]
      >) {
        assignments.push(`${CYCLE_PATCH_COLUMNS[key]} = ?`);
        values.push(
          key === "plan" || key === "result" ? (value === null ? null : safeJson(value)) : value,
        );
      }
      if (isTerminalCycleState(state)) {
        assignments.push("completed_at = ?");
        values.push(new Date().toISOString());
      }
      values.push(id);
      this.#db
        .prepare(`UPDATE redemption_cycles SET ${assignments.join(", ")} WHERE id = ?`)
        .run(...values);
      const updated = this.getCycle(id);
      if (!updated) throw new Error(`redemption cycle ${id} disappeared after update`);
      return updated;
    })();
  }

  getControl(approvalScope?: string): RedemptionControl {
    const row = this.#db
      .prepare(
        `SELECT paused, approval_pending, approval_expires_at, approval_scope, updated_at
         FROM redemption_control WHERE id = 1`,
      )
      .get() as ControlRow | undefined;
    if (!row) throw new Error("redemption control state is missing");
    return {
      paused: row.paused === 1,
      approvalPending:
        row.approval_pending === 1 &&
        (approvalScope === undefined || row.approval_scope === approvalScope),
      approvalExpiresAt:
        approvalScope === undefined || row.approval_scope === approvalScope
          ? row.approval_expires_at
          : null,
      updatedAt: row.updated_at,
    };
  }

  setPaused(paused: boolean, approvalScope?: string): RedemptionControl {
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `UPDATE redemption_control
         SET paused = ?, approval_pending = CASE WHEN ? = 1 THEN 0 ELSE approval_pending END,
             approval_expires_at = CASE WHEN ? = 1 THEN NULL ELSE approval_expires_at END,
             approval_scope = CASE WHEN ? = 1 THEN NULL ELSE approval_scope END,
             updated_at = ?
         WHERE id = 1`,
      )
      .run(paused ? 1 : 0, paused ? 1 : 0, paused ? 1 : 0, paused ? 1 : 0, now);
    return this.getControl(approvalScope);
  }

  grantOneShotApproval(ttlMs: number, approvalScope: string): RedemptionControl {
    if (!Number.isInteger(ttlMs) || ttlMs < 1_000) {
      throw new RangeError("redemption approval TTL must be at least 1000ms");
    }
    if (!approvalScope) throw new Error("redemption approval scope is required");
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const result = this.#db
      .prepare(
        `UPDATE redemption_control
         SET approval_pending = 1, approval_expires_at = ?, approval_scope = ?, updated_at = ?
         WHERE id = 1 AND paused = 0`,
      )
      .run(expiresAt, approvalScope, now);
    if (result.changes !== 1) {
      throw new Error("redemption automation must be resumed before approval can be granted");
    }
    return this.getControl(approvalScope);
  }

  revokeOneShotApproval(): RedemptionControl {
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `UPDATE redemption_control
         SET approval_pending = 0, approval_expires_at = NULL, approval_scope = NULL,
             updated_at = ?
         WHERE id = 1`,
      )
      .run(now);
    return this.getControl();
  }

  consumeOneShotApproval(approvalScope: string): boolean {
    const now = new Date().toISOString();
    const result = this.#db
      .prepare(
        `UPDATE redemption_control
         SET approval_pending = 0, approval_expires_at = NULL, approval_scope = NULL,
             updated_at = ?
         WHERE id = 1 AND paused = 0 AND approval_pending = 1
           AND approval_expires_at IS NOT NULL AND approval_expires_at > ?
           AND approval_scope = ?`,
      )
      .run(now, now, approvalScope);
    return result.changes === 1;
  }

  transition(
    id: string,
    state: RedemptionAttemptState,
    patch: RedemptionAttemptPatch = {},
  ): RedemptionAttempt {
    return this.#db.transaction(() => {
      const current = this.get(id);
      if (!current) throw new Error(`unknown redemption attempt ${id}`);
      assertRedemptionTransition(current.state, state);
      if (
        patch.actualFeeStroops !== undefined &&
        patch.actualFeeStroops !== null &&
        (patch.actualFeeStroops < 0n ||
          (current.totalFee !== null && patch.actualFeeStroops > current.totalFee))
      ) {
        throw new Error(
          "actual redemption fee must be non-negative and within its persisted fee budget",
        );
      }
      const assignments = ["state = ?", "updated_at = ?"];
      const values: unknown[] = [state, new Date().toISOString()];
      for (const [key, value] of Object.entries(patch) as Array<
        [keyof RedemptionAttemptPatch, RedemptionAttemptPatch[keyof RedemptionAttemptPatch]]
      >) {
        assignments.push(`${PATCH_COLUMNS[key]} = ?`);
        values.push(
          key === "result"
            ? value === null
              ? null
              : safeJson(value)
            : typeof value === "bigint"
              ? value.toString()
              : value,
        );
      }
      if (isTerminalRedemptionState(state)) {
        assignments.push("completed_at = ?");
        values.push(new Date().toISOString());
      }
      values.push(id);
      this.#db
        .prepare(`UPDATE redemption_attempts SET ${assignments.join(", ")} WHERE id = ?`)
        .run(...values);
      const updated = this.get(id);
      if (!updated) throw new Error(`redemption attempt ${id} disappeared after update`);
      return updated;
    })();
  }

  close(): void {
    this.#db.close();
  }
}
