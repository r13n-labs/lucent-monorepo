import type { RedemptionSnapshot } from "./redemption-reader.js";

export type RedemptionResult = {
  requestedDebt: bigint;
  allocatedDebt: bigint;
  redeemedDebt: bigint;
  collateralSent: bigint;
  collateralFee: bigint;
  branchesUsed: number;
};

export type PreparedRedemption = {
  amount: bigint;
  maximumFee: bigint;
  maxIterations: number;
  simulationLedger: bigint;
  simulationResultJson: string;
  projectedResult: RedemptionResult;
  sourceSequence: bigint;
  minTime: bigint;
  maxTime: bigint;
  inclusionFee: bigint;
  resourceFee: bigint;
  totalFee: bigint;
  internal: unknown;
};

export type SignedRedemption = {
  envelopeXdr: string;
  transactionHash: string;
};

export type RedemptionSubmission = {
  status: "PENDING" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR";
  hash: string;
  latestLedger: bigint;
  responseJson: string;
};

export type RedemptionResolutionInput = {
  state: string;
  transactionHash: string | null;
  sourceAccount: string;
  sourceSequence: bigint | null;
  maxTime: bigint | null;
};

export type RedemptionResolution =
  | { status: "pending" }
  | {
      status: "confirmed";
      ledger: bigint;
      result: RedemptionResult | null;
      actualFeeStroops?: bigint;
    }
  | { status: "failed"; ledger: bigint; error: string; actualFeeStroops?: bigint }
  | { status: "expired-unobserved" }
  | { status: "ambiguous"; reason: string };

export interface RedemptionExecutor {
  readonly sourceAccount: string | null;
  verifyDeployment(snapshot: RedemptionSnapshot): Promise<void>;
  getSignerBalance(): Promise<bigint>;
  getStarUsdBalance(): Promise<bigint>;
  prepare(amount: bigint, maximumFee: bigint, maxIterations?: number): Promise<PreparedRedemption>;
  sign(prepared: PreparedRedemption): Promise<SignedRedemption>;
  submit(envelopeXdr: string, expectedTransactionHash: string): Promise<RedemptionSubmission>;
  resolveOnce(attempt: RedemptionResolutionInput): Promise<RedemptionResolution>;
}

export class RedemptionPreparationError extends Error {
  constructor(
    message: string,
    readonly classification:
      | "simulation_rejected"
      | "state_restoration_required"
      | "fee_cap_exceeded"
      | "authorization_mismatch",
  ) {
    super(message);
    this.name = "RedemptionPreparationError";
  }
}

export class RedemptionEnvelopeIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedemptionEnvelopeIntegrityError";
  }
}

export class RedemptionCompatibilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedemptionCompatibilityError";
  }
}
