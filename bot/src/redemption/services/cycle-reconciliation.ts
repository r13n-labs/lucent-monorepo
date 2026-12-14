import type { TransactionAuditEvidence } from "../ports/transaction-auditor.js";

export type CycleAuditableAttempt = {
  state: string;
  sourceAccount: string;
  sourceSequence: bigint | null;
  transactionHash: string | null;
  totalFee: bigint | null;
  actualFeeStroops: bigint | null;
  confirmedLedger: bigint | null;
};

function terminalWithoutSubmission(attempt: CycleAuditableAttempt): boolean {
  return ["SimulationRejected", "PolicyRejected", "ExpiredUnobserved", "Abandoned"].includes(
    attempt.state,
  );
}

export function expectedCycleLegAuditIssue(
  attempt: CycleAuditableAttempt | null,
  transaction: TransactionAuditEvidence | null,
): string | null {
  if (!attempt) {
    return transaction === null ? null : "missing attempt has unexpected transaction evidence";
  }
  if (!attempt.transactionHash) {
    if (transaction !== null) return "attempt without a hash has unexpected transaction evidence";
    return terminalWithoutSubmission(attempt)
      ? null
      : "non-terminal attempt has no transaction hash";
  }
  if (!transaction) return "persisted transaction hash has no transaction audit evidence";
  if (transaction.transactionHash !== attempt.transactionHash) {
    return "transaction audit hash does not match the persisted attempt";
  }
  if (transaction.status === "NOT_FOUND") {
    return terminalWithoutSubmission(attempt)
      ? null
      : "persisted transaction hash is not present in retained RPC history";
  }
  if (transaction.feeBump) return "fee-bump transaction evidence is not supported";
  if (transaction.sourceAccount !== attempt.sourceAccount) {
    return "transaction source does not match the persisted cycle signer";
  }
  if (transaction.feeSource !== attempt.sourceAccount) {
    return "transaction fee source does not match the persisted cycle signer";
  }
  if (attempt.sourceSequence === null || transaction.sourceSequence !== attempt.sourceSequence) {
    return "transaction sequence does not match the persisted attempt";
  }
  if (transaction.status === "SUCCESS" && attempt.state !== "Confirmed") {
    return `successful transaction conflicts with persisted ${attempt.state} state`;
  }
  if (transaction.status === "FAILED" && attempt.state !== "Failed") {
    return `failed transaction conflicts with persisted ${attempt.state} state`;
  }
  if (transaction.ledger === null || transaction.createdAt === null) {
    return "conclusive transaction is missing ledger or close-time evidence";
  }
  if (attempt.confirmedLedger !== null && transaction.ledger !== attempt.confirmedLedger) {
    return "transaction ledger does not match the persisted attempt";
  }
  if (transaction.actualFeeStroops === null) return "conclusive transaction is missing charged fee";
  if (attempt.totalFee !== null && transaction.actualFeeStroops > attempt.totalFee) {
    return "charged fee exceeds the persisted transaction fee budget";
  }
  if (
    attempt.actualFeeStroops !== null &&
    transaction.actualFeeStroops !== attempt.actualFeeStroops
  ) {
    return "charged fee does not match the persisted attempt";
  }
  return null;
}

export const CYCLE_RECONCILIATION_OUTCOMES = [
  "Unresolved",
  "VerifiedExposed",
  "VerifiedClosed",
  "VerifiedNeutralized",
] as const;

export type CycleReconciliationOutcome = (typeof CYCLE_RECONCILIATION_OUTCOMES)[number];

export type CycleLegAudit = {
  attemptId: string;
  persistedState: string | null;
  transaction: TransactionAuditEvidence | null;
  conclusive: boolean;
  issue: string | null;
};

export type CycleBalanceSnapshot = {
  settlement: bigint;
  starUsd: bigint;
  collateral: bigint;
  native: bigint;
  observedAt: string;
};

export type CycleReconciliationEvidence = {
  allLegsConclusive: boolean;
  buy: CycleLegAudit;
  redemption: CycleLegAudit;
  sell: CycleLegAudit;
  residualStarUsd: bigint | null;
  residualCollateral: bigint | null;
  actualFeeStroops: bigint;
  estimatedActualFeeCostSettlement: bigint | null;
  grossSettlementProfit: bigint | null;
  estimatedNetProfitAfterActualFees: bigint | null;
  balances: CycleBalanceSnapshot;
  neutralization: {
    checkpointReconciliationId: string;
    externalTransactions: TransactionAuditEvidence[];
    starUsdRemoved: bigint;
    collateralRemoved: bigint;
    settlementChange: bigint;
    externalActualFeeStroops: bigint;
  } | null;
  issues: string[];
};

export type CycleReconciliation = {
  id: string;
  cycleId: string;
  networkFingerprint: string;
  sourceAccount: string;
  outcome: CycleReconciliationOutcome;
  releasesExposure: boolean;
  operatorId: string;
  note: string;
  evidence: CycleReconciliationEvidence;
  createdAt: string;
};
