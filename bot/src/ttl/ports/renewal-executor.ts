import type { TtlRenewalAttempt } from "../domain/renewal-attempt.js";
import type { TtlRenewalBatch } from "../domain/renewal-plan.js";

export type PreparedTtlRenewal = {
  batch: TtlRenewalBatch;
  networkMaximumTtl: number;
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

export type SignedTtlRenewal = {
  envelopeXdr: string;
  transactionHash: string;
};

export type TtlRenewalSubmission = {
  status: "PENDING" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR";
  hash: string;
  latestLedger: bigint;
  responseJson: string;
  errorResult?: string | null;
};

export type TtlRenewalResolution =
  | { status: "pending" }
  | { status: "confirmed"; ledger: bigint; actualFeeStroops?: bigint }
  | { status: "failed"; ledger: bigint; error: string; actualFeeStroops?: bigint }
  | { status: "expired-unobserved" }
  | { status: "ambiguous"; reason: string };

export interface TtlRenewalExecutor {
  readonly sourceAccount: string;
  getSignerBalance(): Promise<bigint>;
  prepare(batch: TtlRenewalBatch): Promise<PreparedTtlRenewal>;
  sign(prepared: PreparedTtlRenewal): Promise<SignedTtlRenewal>;
  submit(attempt: TtlRenewalAttempt): Promise<TtlRenewalSubmission>;
  resolveOnce(attempt: TtlRenewalAttempt): Promise<TtlRenewalResolution>;
}

export class TtlRenewalPreparationError extends Error {
  constructor(
    message: string,
    readonly classification:
      | "simulation_rejected"
      | "state_restoration_required"
      | "fee_cap_exceeded"
      | "resource_limit_exceeded"
      | "network_ttl_limit",
  ) {
    super(message);
    this.name = "TtlRenewalPreparationError";
  }
}

export class TtlRenewalEnvelopeIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TtlRenewalEnvelopeIntegrityError";
  }
}
