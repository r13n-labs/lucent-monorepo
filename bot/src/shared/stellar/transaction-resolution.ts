import { rpc } from "@stellar/stellar-sdk";

import { runWithRpcPriority } from "./rpc-limiter.js";
import type { RpcPool } from "./rpc-pool.js";

export type TransactionLookupResponse = Awaited<ReturnType<rpc.Server["getTransaction"]>>;

export class RpcAgreementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RpcAgreementError";
  }
}

export class RpcUnavailableError extends RpcAgreementError {}

// Everything below reads on behalf of a transaction that is about to be signed or has been
// submitted (the readiness check before signing, the status lookups and the sequence check that
// resolve it), so it is queued ahead of background monitoring reads.

export async function assertResolutionRpcReady(
  pool: Pick<RpcPool, "probeAll">,
  quorum: number,
): Promise<void> {
  if (!Number.isInteger(quorum) || quorum < 1) {
    throw new RpcAgreementError("transaction resolution quorum must be a positive integer");
  }
  const statuses = await runWithRpcPriority("execution", () => pool.probeAll());
  const healthy = statuses.filter((status) => status.healthy).length;
  if (healthy < quorum) {
    throw new RpcUnavailableError(
      `healthy read RPC count ${healthy} is below the required resolution quorum ${quorum}`,
    );
  }
}

function xdrFingerprint(value: { toXDR(format: "base64"): string } | undefined): string {
  return value?.toXDR("base64") ?? "";
}

function xdrListFingerprint(
  values: readonly { toXDR(format: "base64"): string }[] | undefined,
): string {
  return values?.map((value) => value.toXDR("base64")).join(",") ?? "";
}

function terminalFingerprint(response: TransactionLookupResponse): string {
  if (
    response.status !== rpc.Api.GetTransactionStatus.SUCCESS &&
    response.status !== rpc.Api.GetTransactionStatus.FAILED
  ) {
    throw new RpcAgreementError("cannot fingerprint a non-terminal transaction response");
  }
  return [
    response.status,
    response.txHash,
    response.ledger,
    response.createdAt,
    response.applicationOrder,
    response.feeBump,
    xdrFingerprint(response.envelopeXdr),
    xdrFingerprint(response.resultXdr),
    xdrFingerprint(response.resultMetaXdr),
    response.status === rpc.Api.GetTransactionStatus.SUCCESS
      ? xdrFingerprint(response.returnValue)
      : "",
    xdrListFingerprint(response.events.transactionEventsXdr),
    xdrListFingerprint(response.events.contractEventsXdr.flat()),
    xdrListFingerprint(response.diagnosticEventsXdr),
  ].join(":");
}

export function selectTransactionObservation(
  responses: readonly TransactionLookupResponse[],
  transactionHash: string,
  quorum: number,
): TransactionLookupResponse {
  if (!Number.isInteger(quorum) || quorum < 1) {
    throw new RpcAgreementError("transaction resolution quorum must be a positive integer");
  }
  if (responses.length < quorum) {
    throw new RpcAgreementError(
      `transaction resolution has ${responses.length}/${quorum} required RPC responses`,
    );
  }
  const terminalGroups = new Map<string, TransactionLookupResponse[]>();
  const missing: TransactionLookupResponse[] = [];
  for (const response of responses) {
    if (response.txHash !== transactionHash) {
      throw new RpcAgreementError("transaction RPC returned a different transaction hash");
    }
    if (
      response.status === rpc.Api.GetTransactionStatus.SUCCESS ||
      response.status === rpc.Api.GetTransactionStatus.FAILED
    ) {
      const fingerprint = terminalFingerprint(response);
      const group = terminalGroups.get(fingerprint) ?? [];
      group.push(response);
      terminalGroups.set(fingerprint, group);
    } else if (response.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      missing.push(response);
    } else {
      throw new RpcAgreementError("transaction RPC returned an unsupported status");
    }
  }

  const agreedTerminal = [...terminalGroups.values()].filter((group) => group.length >= quorum);
  if (agreedTerminal.length === 1) {
    const selected = agreedTerminal[0]?.[0];
    if (selected) return selected;
  }
  if (agreedTerminal.length > 1 || terminalGroups.size > 0) {
    throw new RpcAgreementError("transaction RPCs did not agree on one terminal result");
  }
  if (missing.length < quorum) {
    throw new RpcAgreementError(
      `transaction absence has ${missing.length}/${quorum} required RPC observations`,
    );
  }
  return missing.reduce((oldest, candidate) =>
    BigInt(candidate.latestLedgerCloseTime) < BigInt(oldest.latestLedgerCloseTime)
      ? candidate
      : oldest,
  );
}

export async function getTransactionAcrossRpc(
  pool: RpcPool,
  transactionHash: string,
  quorum: number,
): Promise<TransactionLookupResponse> {
  const observations = await runWithRpcPriority("execution", () =>
    pool.queryEndpoints("resolve transaction", quorum, (endpoint) =>
      endpoint.server.getTransaction(transactionHash),
    ),
  );
  return selectTransactionObservation(
    observations.map((observation) => observation.value),
    transactionHash,
    quorum,
  );
}

export async function getMaximumAccountSequenceAcrossRpc(
  pool: RpcPool,
  sourceAccount: string,
  quorum: number,
): Promise<bigint> {
  const observations = await runWithRpcPriority("execution", () =>
    pool.queryEndpoints("resolve source sequence", quorum, (endpoint) =>
      endpoint.server.getAccount(sourceAccount),
    ),
  );
  return observations.reduce((maximum, observation) => {
    const sequence = BigInt(observation.value.sequenceNumber());
    return sequence > maximum ? sequence : maximum;
  }, 0n);
}
