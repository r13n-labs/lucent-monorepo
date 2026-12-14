import type {
  TtlRenewalAttempt,
  TtlRenewalAttemptPatch,
  TtlRenewalAttemptState,
} from "../domain/renewal-attempt.js";
import type { TtlRenewalBatch } from "../domain/renewal-plan.js";

export type TtlSpendSummary = {
  since: string;
  transactionCount: number;
  entryCount: number;
  feeStroops: bigint;
};

export interface TtlRenewalStore {
  createAttempt(input: {
    id: string;
    networkFingerprint: string;
    sourceAccount: string;
    batch: TtlRenewalBatch;
    preflight: unknown;
  }): TtlRenewalAttempt;
  getAttempt(id: string): TtlRenewalAttempt | null;
  listActiveAttempts(networkFingerprint: string, sourceAccount: string): TtlRenewalAttempt[];
  listRecentAttempts(
    networkFingerprint: string,
    sourceAccount: string,
    limit?: number,
  ): TtlRenewalAttempt[];
  getSpendSince(since: string): TtlSpendSummary;
  transitionAttempt(
    id: string,
    state: TtlRenewalAttemptState,
    patch?: TtlRenewalAttemptPatch,
  ): TtlRenewalAttempt;
}
