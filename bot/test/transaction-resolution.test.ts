import { rpc } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import {
  type TransactionLookupResponse,
  assertResolutionRpcReady,
  selectTransactionObservation,
} from "../src/shared/stellar/transaction-resolution.js";

const hash = "ab".repeat(32);

function xdrValue(value: string) {
  return { toXDR: () => value };
}

function success(ledger: number, marker = "one"): TransactionLookupResponse {
  return {
    status: rpc.Api.GetTransactionStatus.SUCCESS,
    txHash: hash,
    ledger,
    envelopeXdr: xdrValue(`envelope-${marker}`),
    resultXdr: xdrValue(`result-${marker}`),
    resultMetaXdr: xdrValue(`meta-${marker}`),
    returnValue: xdrValue(`return-${marker}`),
    events: { contractEventsXdr: [], transactionEventsXdr: [] },
    createdAt: 2_000_000_000,
    applicationOrder: 1,
    feeBump: false,
    latestLedger: ledger,
    latestLedgerCloseTime: 2_000_000_000,
  } as unknown as TransactionLookupResponse;
}

function failed(ledger: number, marker = "one"): TransactionLookupResponse {
  return {
    status: rpc.Api.GetTransactionStatus.FAILED,
    txHash: hash,
    ledger,
    envelopeXdr: xdrValue(`envelope-${marker}`),
    resultXdr: xdrValue(`result-${marker}`),
    resultMetaXdr: xdrValue(`meta-${marker}`),
    events: { contractEventsXdr: [], transactionEventsXdr: [] },
    createdAt: 2_000_000_000,
    applicationOrder: 1,
    feeBump: false,
    latestLedger: ledger,
    latestLedgerCloseTime: 2_000_000_000,
  } as unknown as TransactionLookupResponse;
}

function missing(latestLedger: number, closeTime: number): TransactionLookupResponse {
  return {
    status: rpc.Api.GetTransactionStatus.NOT_FOUND,
    txHash: hash,
    latestLedger,
    latestLedgerCloseTime: closeTime,
  } as unknown as TransactionLookupResponse;
}

describe("multi-RPC transaction resolution", () => {
  it("blocks new signing when healthy RPCs are below the resolution quorum", async () => {
    const pool = {
      probeAll: async () => [
        {
          url: "https://one.example.test",
          healthy: true,
          failures: 0,
          lastError: null,
          lastSuccessAt: new Date().toISOString(),
          lastFailureAt: null,
          cooldownUntil: null,
        },
        {
          url: "https://two.example.test",
          healthy: false,
          failures: 1,
          lastError: "offline",
          lastSuccessAt: null,
          lastFailureAt: new Date().toISOString(),
          cooldownUntil: null,
        },
      ],
    };
    await expect(assertResolutionRpcReady(pool, 2)).rejects.toThrow(/below.*quorum/);
    await expect(assertResolutionRpcReady(pool, 1)).resolves.toBeUndefined();
  });

  it("prefers a terminal result over a lagging not-found observation", () => {
    expect(selectTransactionObservation([missing(100, 1_000), success(99)], hash, 1).status).toBe(
      rpc.Api.GetTransactionStatus.SUCCESS,
    );
  });

  it("requires the configured number of identical terminal observations", () => {
    expect(selectTransactionObservation([success(99), success(99)], hash, 2).status).toBe(
      rpc.Api.GetTransactionStatus.SUCCESS,
    );
    expect(() => selectTransactionObservation([success(99), missing(100, 1_000)], hash, 2)).toThrow(
      /did not agree/,
    );
  });

  it("rejects contradictory terminal RPC results even with a quorum of one", () => {
    expect(() => selectTransactionObservation([success(99), failed(99)], hash, 1)).toThrow(
      /did not agree/,
    );
    expect(() =>
      selectTransactionObservation([success(99), success(99, "altered")], hash, 1),
    ).toThrow(/did not agree/);
  });

  it("uses the oldest successful not-found clock before deciding expiry", () => {
    const selected = selectTransactionObservation(
      [missing(110, 2_000), missing(108, 1_900)],
      hash,
      2,
    );
    expect(selected.latestLedger).toBe(108);
    expect(selected.latestLedgerCloseTime).toBe(1_900);
  });

  it("rejects a response bound to a different hash", () => {
    const response = { ...missing(100, 1_000), txHash: "cd".repeat(32) };
    expect(() => selectTransactionObservation([response], hash, 1)).toThrow(/different.*hash/);
  });
});
