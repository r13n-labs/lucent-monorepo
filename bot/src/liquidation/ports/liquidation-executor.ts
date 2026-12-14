import type { NormalizedBranch } from "../config/types.js";
import type { LiquidationAttempt } from "../domain/liquidation-attempt.js";

export type LiquidationTotals = {
  debtOffset: bigint;
  debtRedistributed: bigint;
  collateralToStabilityPool: bigint;
  collateralRedistributed: bigint;
  collateralSurplus: bigint;
  collateralCompensation: bigint;
  trovesLiquidated: number;
};

export type PreparedLiquidation = {
  branchId: string;
  troveIds: number[];
  simulationLedger: bigint;
  simulationResultJson: string;
  sourceSequence: bigint;
  minTime: bigint;
  maxTime: bigint;
  inclusionFee: bigint;
  resourceFee: bigint;
  totalFee: bigint;
  internal: unknown;
};

export type SignedLiquidation = {
  envelopeXdr: string;
  transactionHash: string;
};

export type SubmissionResult = {
  status: "PENDING" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR";
  hash: string;
  latestLedger: bigint;
  responseJson: string;
};

export type TransactionResolution =
  | { status: "pending" }
  | { status: "confirmed"; ledger: bigint; totals: LiquidationTotals | null }
  | { status: "failed"; ledger: bigint; error: string }
  | { status: "expired-unobserved" }
  | { status: "ambiguous"; reason: string };

export interface LiquidationExecutor {
  readonly sourceAccount: string | null;
  verifyBranch(branch: NormalizedBranch): Promise<void>;
  getSignerBalance(sourceAccount: string): Promise<bigint>;
  prepare(branch: NormalizedBranch, troveIds: number[]): Promise<PreparedLiquidation>;
  sign(prepared: PreparedLiquidation): Promise<SignedLiquidation>;
  submit(signedEnvelopeXdr: string, expectedHash: string): Promise<SubmissionResult>;
  resolveOnce(attempt: LiquidationAttempt): Promise<TransactionResolution>;
}

export class LiquidationPreparationError extends Error {
  constructor(
    message: string,
    readonly classification:
      | "simulation_rejected"
      | "state_restoration_required"
      | "fee_cap_exceeded"
      | "authorization_mismatch"
      | "cannot_redistribute"
      | "nothing_to_liquidate",
  ) {
    super(message);
    this.name = "LiquidationPreparationError";
  }
}

export class ContractCompatibilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractCompatibilityError";
  }
}
