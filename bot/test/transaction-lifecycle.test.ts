import { resolve } from "node:path";

import {
  Account,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc,
} from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/liquidation/config/schema.js";
import type { LiquidationAttempt } from "../src/liquidation/domain/liquidation-attempt.js";
import { StellarLiquidationExecutor } from "../src/liquidation/stellar/liquidation-executor.js";
import { RpcPool } from "../src/shared/stellar/rpc-pool.js";
import {
  decodePersistedTransaction,
  resolveTransaction,
  submitTransaction,
} from "../src/shared/stellar/transaction-lifecycle.js";

const hash = "ab".repeat(32);
const attempt = {
  transactionHash: hash,
  sourceAccount: Keypair.random().publicKey(),
  sourceSequence: 10n,
  maxTime: 100n,
  state: "Submitted",
};
function absent(time: number) {
  return {
    status: rpc.Api.GetTransactionStatus.NOT_FOUND,
    txHash: hash,
    latestLedger: 200,
    latestLedgerCloseTime: time,
  } as Awaited<ReturnType<rpc.Server["getTransaction"]>>;
}
function setup() {
  const pool = new RpcPool(["https://one.example.test", "https://two.example.test"]);
  const server = new rpc.Server("https://submit.example.test");
  const pinned = vi.spyOn(server, "getTransaction");
  return {
    pool,
    server,
    pinned,
    confirmed: () => ({ status: "confirmed" }),
    failed: () => ({ status: "failed" }),
  };
}
afterEach(() => vi.restoreAllMocks());

describe("shared transaction lifecycle", () => {
  it("uses read RPCs and the oldest quorum clock instead of the pinned submit endpoint", async () => {
    const options = setup();
    vi.spyOn(rpc.Server.prototype, "getTransaction")
      .mockResolvedValueOnce(absent(101))
      .mockResolvedValueOnce(absent(99));
    const sequence = vi.spyOn(rpc.Server.prototype, "getAccount");
    await expect(resolveTransaction(attempt, { ...options, quorum: 2 })).resolves.toEqual({
      status: "pending",
    });
    expect(options.pinned).not.toHaveBeenCalled();
    expect(sequence).not.toHaveBeenCalled();
  });
  it("retains ambiguity when any read RPC observes an advanced source sequence", async () => {
    const options = setup();
    vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(absent(101));
    vi.spyOn(rpc.Server.prototype, "getAccount")
      .mockResolvedValueOnce(new Account(attempt.sourceAccount, "9"))
      .mockResolvedValueOnce(new Account(attempt.sourceAccount, "10"));
    await expect(resolveTransaction(attempt, { ...options, quorum: 2 })).resolves.toMatchObject({
      status: "ambiguous",
    });
    expect(options.pinned).not.toHaveBeenCalled();
  });
  it("only proves expiration after a quorum of absence and unused sequences", async () => {
    const options = setup();
    vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(absent(101));
    vi.spyOn(rpc.Server.prototype, "getAccount").mockResolvedValue(
      new Account(attempt.sourceAccount, "9"),
    );
    await expect(resolveTransaction(attempt, { ...options, quorum: 2 })).resolves.toEqual({
      status: "expired-unobserved",
    });
  });
  it("does not expire an attempt with insufficient read responses", async () => {
    const options = setup();
    vi.spyOn(rpc.Server.prototype, "getTransaction")
      .mockResolvedValueOnce(absent(101))
      .mockRejectedValueOnce(new Error("offline"));
    await expect(resolveTransaction(attempt, { ...options, quorum: 2 })).rejects.toThrow();
  });
  it("wires liquidation recovery to the read quorum for both transaction and sequence evidence", async () => {
    const options = setup();
    const deployment = loadConfig({
      LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/local-deployment.json"),
      VIEWER_PUBLIC_KEY: attempt.sourceAccount,
    }).deployment;
    vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(absent(101));
    vi.spyOn(rpc.Server.prototype, "getAccount").mockResolvedValue(
      new Account(attempt.sourceAccount, "9"),
    );
    const query = vi.spyOn(options.pool, "queryEndpoints");
    const executor = new StellarLiquidationExecutor({
      deployment,
      sourceKeypair: null,
      submitHeaders: {},
      resolutionRpcPool: options.pool,
      resolutionRpcQuorum: 2,
      feePolicy: {
        minimumInclusionFee: 100n,
        percentile: null,
        multiplierBps: 10000n,
        flatIncrement: 0n,
        maximumTransactionFee: 10000n,
      },
      transactionTimeoutSeconds: 60,
      authLedgerTtl: 20,
    });
    await expect(
      executor.resolveOnce({ ...attempt, branchId: "xlm" } as LiquidationAttempt),
    ).resolves.toEqual({ status: "expired-unobserved" });
    expect(query.mock.calls.map(([operation, quorum]) => [operation, quorum])).toEqual([
      ["resolve transaction", 2],
      ["resolve source sequence", 2],
    ]);
  });
  it("checks persisted envelope identity and treats a mismatched submit response as uncertain", async () => {
    const key = Keypair.random();
    const transaction = new TransactionBuilder(new Account(key.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.manageData({ name: "test", value: "value" }))
      .setTimeout(60)
      .build();
    expect(() =>
      decodePersistedTransaction(
        transaction.toXDR(),
        Networks.TESTNET,
        hash,
        (message) => new Error(message),
      ),
    ).toThrow(/does not match/);
    const sendTransaction = vi
      .fn()
      .mockResolvedValue({ status: "PENDING", hash, latestLedger: 1, latestLedgerCloseTime: 1 });
    await expect(submitTransaction({ sendTransaction }, transaction)).rejects.toThrow(
      /different transaction hash/,
    );
    expect(sendTransaction).toHaveBeenCalledOnce();
  });
});
