export type TransactionAuditEvidence = {
  transactionHash: string;
  status: "SUCCESS" | "FAILED" | "NOT_FOUND";
  sourceAccount: string | null;
  sourceSequence: bigint | null;
  feeSource: string | null;
  feeBump: boolean;
  ledger: bigint | null;
  createdAt: string | null;
  actualFeeStroops: bigint | null;
  latestLedger: bigint;
  latestLedgerCloseTime: bigint;
  tokenTransfers: Array<{
    tokenContract: string;
    from: string;
    to: string;
    amount: bigint;
  }>;
};

export interface TransactionAuditor {
  audit(transactionHash: string): Promise<TransactionAuditEvidence>;
}
