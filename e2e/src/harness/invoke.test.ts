import { describe, expect, it } from "vitest";
import { rpc } from "@stellar/stellar-sdk";
import {
  extractContractError,
  simulationSubmitDecision,
  submitOnceAndPoll,
} from "./invoke.js";

describe("SDK submit-once harness", () => {
  it("does not submit a simulation error", () => {
    const sim = { error: "host trapped", id: "1" } as rpc.Api.SimulateTransactionResponse;
    const decision = simulationSubmitDecision(sim);
    expect(decision.type).toBe("do_not_submit");
  });

  it("polls the first hash and never resends", async () => {
    let sendCount = 0;
    let pollCount = 0;
    const hash = "aa".repeat(32);
    const { hash: seen, sendCount: sent, getTx } = await submitOnceAndPoll({
      pollIntervalMs: 1,
      pollTimeoutMs: 50,
      send: async () => {
        sendCount += 1;
        return {
          status: "PENDING",
          hash,
          latestLedger: 1,
          latestLedgerCloseTime: 1,
        } as rpc.Api.SendTransactionResponse;
      },
      getTransaction: async (requested) => {
        expect(requested).toBe(hash);
        pollCount += 1;
        if (pollCount < 2) {
          return {
            status: rpc.Api.GetTransactionStatus.NOT_FOUND,
            txHash: hash,
            latestLedger: 1,
            latestLedgerCloseTime: 1,
            oldestLedger: 1,
            oldestLedgerCloseTime: 1,
          } as rpc.Api.GetTransactionResponse;
        }
        return {
          status: rpc.Api.GetTransactionStatus.SUCCESS,
          txHash: hash,
          ledger: 9,
          latestLedger: 9,
          latestLedgerCloseTime: 1,
          oldestLedger: 1,
          oldestLedgerCloseTime: 1,
        } as rpc.Api.GetTransactionResponse;
      },
    });
    expect(seen).toBe(hash);
    expect(sent).toBe(1);
    expect(sendCount).toBe(1);
    expect(getTx.status).toBe(rpc.Api.GetTransactionStatus.SUCCESS);
  });

  it("does not resend after an on-chain failure", async () => {
    let sendCount = 0;
    const hash = "bb".repeat(32);
    const { sendCount: sent, getTx } = await submitOnceAndPoll({
      send: async () => {
        sendCount += 1;
        return {
          status: "PENDING",
          hash,
          latestLedger: 1,
          latestLedgerCloseTime: 1,
        } as rpc.Api.SendTransactionResponse;
      },
      getTransaction: async () =>
        ({
          status: rpc.Api.GetTransactionStatus.FAILED,
          txHash: hash,
          ledger: 3,
          latestLedger: 3,
          latestLedgerCloseTime: 1,
          oldestLedger: 1,
          oldestLedgerCloseTime: 1,
          resultXdr: { _hint: "Error(Contract, #17)" },
        }) as unknown as rpc.Api.GetTransactionResponse,
    });
    expect(sent).toBe(1);
    expect(sendCount).toBe(1);
    expect(getTx.status).toBe(rpc.Api.GetTransactionStatus.FAILED);
    expect(
      extractContractError({
        resultXdr: "Error(Contract, #17)",
      } as unknown as rpc.Api.GetFailedTransactionResponse),
    ).toBe("contract error #17");
  });

  it("treats a pre-acceptance send ERROR as terminal (no retry)", async () => {
    let sendCount = 0;
    await expect(
      submitOnceAndPoll({
        send: async () => {
          sendCount += 1;
          return {
            status: "ERROR",
            hash: "",
            latestLedger: 1,
            latestLedgerCloseTime: 1,
            errorResult: { extras: "nope" },
          } as unknown as rpc.Api.SendTransactionResponse;
        },
        getTransaction: async () => {
          throw new Error("getTransaction must not run after send ERROR");
        },
      }),
    ).rejects.toThrow(/send rejected/);
    expect(sendCount).toBe(1);
  });
});
