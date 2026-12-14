import {
  TransactionBuilder,
  rpc,
  type Transaction,
  type FeeBumpTransaction,
  type xdr,
} from "@stellar/stellar-sdk";

import { safeJson } from "../serialization/json.js";
import type { RpcPool } from "./rpc-pool.js";
import {
  getTransactionAcrossRpc,
  selectTransactionObservation,
  getMaximumAccountSequenceAcrossRpc,
  type TransactionLookupResponse,
} from "./transaction-resolution.js";

export type ResolutionAttempt = {
  transactionHash: string | null;
  sourceAccount: string;
  sourceSequence: bigint | null;
  maxTime: bigint | null;
  state: string;
};
export type AbsentTransaction =
  | { status: "pending" }
  | { status: "expired-unobserved" }
  | { status: "ambiguous"; reason: string };

export function classifyAbsentTransaction(
  attempt: ResolutionAttempt,
  closeTime: bigint,
  sequence: bigint | null,
  options: { label?: string; missingExpiration?: "pending" | "ambiguous" } = {},
): AbsentTransaction {
  const label = options.label ?? "attempt";
  if (!attempt.maxTime)
    return options.missingExpiration === "pending"
      ? { status: "pending" }
      : { status: "ambiguous", reason: `${label} has no persisted expiration time` };
  if (closeTime <= attempt.maxTime) return { status: "pending" };
  // Signed is persisted before SendStarted; no send was attempted in this state.
  if (attempt.state === "Signed") return { status: "expired-unobserved" };
  if (!attempt.sourceSequence)
    return { status: "ambiguous", reason: `expired ${label} has no source sequence` };
  if (sequence === null)
    return { status: "ambiguous", reason: `expired ${label} source sequence was not resolved` };
  if (sequence < attempt.sourceSequence) return { status: "expired-unobserved" };
  return {
    status: "ambiguous",
    reason: "transaction is absent after expiry but the source sequence advanced",
  };
}

export async function resolveTransaction<T>(
  attempt: ResolutionAttempt,
  options: {
    server: Pick<rpc.Server, "getTransaction" | "getAccount">;
    pool?: RpcPool;
    quorum?: number;
    label?: string;
    missingExpiration?: "pending" | "ambiguous";
    confirmed: (response: Extract<TransactionLookupResponse, { status: "SUCCESS" }>) => T;
    failed: (response: Extract<TransactionLookupResponse, { status: "FAILED" }>) => T;
  },
): Promise<T | AbsentTransaction> {
  if (!attempt.transactionHash)
    return {
      status: "ambiguous",
      reason: `${options.label ?? "attempt"} has no persisted transaction hash`,
    };
  const response = options.pool
    ? await getTransactionAcrossRpc(options.pool, attempt.transactionHash, options.quorum ?? 1)
    : selectTransactionObservation(
        [await options.server.getTransaction(attempt.transactionHash)],
        attempt.transactionHash,
        1,
      );
  if (response.status === rpc.Api.GetTransactionStatus.SUCCESS) return options.confirmed(response);
  if (response.status === rpc.Api.GetTransactionStatus.FAILED) return options.failed(response);
  const closeTime = BigInt(response.latestLedgerCloseTime);
  const needsSequence =
    attempt.maxTime !== null &&
    closeTime > attempt.maxTime &&
    attempt.state !== "Signed" &&
    attempt.sourceSequence !== null;
  const sequence = !needsSequence
    ? null
    : options.pool
      ? await getMaximumAccountSequenceAcrossRpc(
          options.pool,
          attempt.sourceAccount,
          options.quorum ?? 1,
        )
      : BigInt((await options.server.getAccount(attempt.sourceAccount)).sequenceNumber());
  return classifyAbsentTransaction(attempt, closeTime, sequence, options);
}

export function decodePersistedTransaction(
  envelope: string,
  passphrase: string,
  hash: string,
  integrityError: (message: string) => Error,
): Transaction | FeeBumpTransaction {
  const transaction = TransactionBuilder.fromXDR(envelope, passphrase);
  if (transaction.hash().toString("hex") !== hash)
    throw integrityError("persisted envelope does not match its transaction hash");
  return transaction;
}

export async function submitTransaction(
  server: Pick<rpc.Server, "sendTransaction">,
  transaction: Transaction | FeeBumpTransaction,
  summarizeError: (result: xdr.TransactionResult | undefined) => string | null = (result) =>
    result?.result().switch().name ?? null,
) {
  const response = await server.sendTransaction(transaction);
  // A mismatched response is ambiguous after the network boundary, never proof
  // that submission failed. Callers persist SendStarted before invoking this.
  if (response.hash !== transaction.hash().toString("hex"))
    throw new Error("submit RPC returned a different transaction hash");
  const errorResult = summarizeError(response.errorResult);
  return {
    status: response.status,
    hash: response.hash,
    latestLedger: BigInt(response.latestLedger),
    errorResult,
    responseJson: safeJson({
      status: response.status,
      hash: response.hash,
      latestLedger: response.latestLedger,
      latestLedgerCloseTime: response.latestLedgerCloseTime,
      errorResult,
    }),
  };
}
