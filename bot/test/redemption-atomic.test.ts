import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  Account,
  Contract,
  Keypair,
  Networks,
  TimeoutInfinite,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadAtomicConfig } from "../src/redemption/config/atomic.js";
import { loadRedemptionConfig } from "../src/redemption/config/schema.js";
import {
  type RedemptionCyclePlan,
  evaluateCycleEconomics,
} from "../src/redemption/domain/cycle.js";
import {
  AtomicDeadlineTooCloseError,
  AtomicExecutor,
  AtomicSimulationError,
  assertAtomicOperation,
  atomicAuthorization,
  atomicRequest,
  parseAtomicReceipt,
} from "../src/redemption/stellar/atomic-executor.js";
import { LocalKeypairEd25519Signer } from "../src/redemption/stellar/ed25519-signer.js";
import {
  type AtomicAttempt,
  AtomicStore,
  atomicJson,
} from "../src/redemption/storage/atomic-store.js";
import { RpcPool } from "../src/shared/stellar/rpc-pool.js";
import {
  getMaximumAccountSequenceAcrossRpc,
  getTransactionAcrossRpc,
} from "../src/shared/stellar/transaction-resolution.js";
import { readProtocol30GetLatestLedgerBody } from "./protocol-fixture.js";

vi.mock("../src/shared/stellar/transaction-resolution.js", () => ({
  assertResolutionRpcReady: vi.fn(),
  getMaximumAccountSequenceAcrossRpc: vi.fn(),
  getTransactionAcrossRpc: vi.fn(),
}));
const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const contract = "CBEJSTM7MGFQW42Z2JTZT7HQLD6YAFEPS35ECM55ORLSS6TKALGRMNG5";
const receipt = {
  nonce: 1n,
  settlement_spent: 100n,
  stablecoin_bought: 100n,
  stablecoin_redeemed: 100n,
  collateral_received: 500n,
  collateral_fee: 2n,
  settlement_received: 150n,
  profit: 50n,
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "atomic-test-"));
  directories.push(dir);
  const path = join(dir, "journal.sqlite");
  const key = Keypair.random();
  const config = loadRedemptionConfig({
    LUCENT_ENV: "testnet",
    LUCENT_RPC_URLS: "https://soroban-testnet.stellar.org",
    LUCENT_SUBMIT_RPC_URL: "https://soroban-testnet.stellar.org",
    LUCENT_NETWORK_PASSPHRASE: Networks.TESTNET,
    LUCENT_DEPLOYMENT_FILE: resolve(import.meta.dirname, "fixtures/testnet-deployment.json"),
    REDEMPTION_VIEWER_PUBLIC_KEY: key.publicKey(),
  });
  const pool = new RpcPool(["https://soroban-testnet.stellar.org"]);
  const signer = new LocalKeypairEd25519Signer(key);
  const executor = new AtomicExecutor(
    config,
    {
      contractId: contract,
      wasmHash: "ab".repeat(32),
      owner: key.publicKey(),
      deadlineSeconds: 60,
    },
    signer,
    pool,
    {
      minimumInclusionFee: 100n,
      percentile: null,
      multiplierBps: 10000n,
      flatIncrement: 0n,
      maximumTransactionFee: 10000n,
    },
  );
  const request = atomicRequest(plan(), 1n, 1000n, 5000000000000n, 5n);
  const operation = new Contract(contract).call("execute", request);
  operation
    .body()
    .invokeHostFunctionOp()
    .auth([atomicAuthorization(contract, request)]);
  const transaction = new TransactionBuilder(new Account(key.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(operation)
    .setTimebounds(0, 1000)
    .build();
  transaction.sign(key);
  const attempt: AtomicAttempt = {
    hash: transaction.hash().toString("hex"),
    envelope: transaction.toXDR(),
    nonce: "1",
    sourceSequence: "2",
    maxTime: "1000",
    settlementInput: "100",
    state: "Signed",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    planJson: atomicJson(plan()),
    resultJson: null,
  };
  return { dir, path, key, config, executor, attempt, signer };
}

function plan(): RedemptionCyclePlan {
  const buyQuote = {
    leg: "buy-star-usd" as const,
    kind: "direct" as const,
    inputToken: "USDC",
    outputToken: "starUSD",
    amountIn: 100n,
    quotedAmountOut: 100n,
    minimumAmountOut: 100n,
    route: [],
    swapChainXdr: null,
    quotedAt: new Date().toISOString(),
  };
  const initialSellQuote = {
    ...buyQuote,
    leg: "sell-collateral" as const,
    kind: "chained" as const,
    inputToken: "XLM",
    outputToken: "USDC",
    amountIn: 500n,
    quotedAmountOut: 150n,
    minimumAmountOut: 140n,
    swapChainXdr: xdr.ScVal.scvVec([]).toXDR("base64"),
  };
  return {
    redemptionAmount: 100n,
    settlementInput: 100n,
    expectedCollateral: 500n,
    buyQuote,
    initialSellQuote,
    activeSellQuote: null,
    maximumFeeReserveSettlement: 9n,
    worstCaseSettlementOutput: 140n,
    worstCaseProfit: 31n,
    plannedAt: new Date().toISOString(),
  };
}

describe("atomic durable journal", () => {
  it("survives restart, reserves pending spend, and prevents a second pending cycle", () => {
    const f = setup();
    let store = new AtomicStore(f.path, "scope");
    store.saveSigned(f.attempt);
    store.close();
    store = new AtomicStore(f.path, "scope");
    expect(store.pending()).toEqual(f.attempt);
    expect(store.spentSince("2000-01-01")).toBe(100n);
    expect(() => store.saveSigned({ ...f.attempt, hash: "cd".repeat(32) })).toThrow();
    store.finish(f.attempt.hash, "Confirmed", { receipt });
    expect(store.pending()).toBeNull();
    expect(store.lastConfirmedAt()).not.toBeNull();
    expect(store.spentSince("2000-01-01")).toBe(100n);
    store.close();
  });
  it("releases capital after a proven expiry and keeps exact large integers", () => {
    const f = setup();
    const store = new AtomicStore(f.path, "scope");
    store.saveSigned({ ...f.attempt, settlementInput: "900719925474099312345" });
    expect(store.spentSince("2000-01-01")).toBe(900719925474099312345n);
    store.finish(f.attempt.hash, "Expired", {});
    expect(store.spentSince("2000-01-01")).toBe(0n);
    expect(() => store.finish(f.attempt.hash, "Confirmed", {})).toThrow();
    store.close();
  });
  it("refuses a journal from another network/contract/operator", () => {
    const f = setup();
    new AtomicStore(f.path, "first").close();
    expect(() => new AtomicStore(f.path, "second")).toThrow(/different network/);
  });
});

describe("atomic encoding and recovery", () => {
  it("refuses to sign an extra operation or altered authorization", () => {
    const f = setup();
    const request = atomicRequest(plan(), 1n, 1000n, 5000000000000n, 5n);
    const op = new Contract(contract).call("execute", request);
    op.body()
      .invokeHostFunctionOp()
      .auth([atomicAuthorization(contract, request)]);
    const create = () =>
      new TransactionBuilder(new Account(f.key.publicKey(), "1"), {
        fee: "100",
        networkPassphrase: Networks.TESTNET,
      });
    const valid = create().addOperation(op).setTimebounds(0, 1000).build();
    expect(() => assertAtomicOperation(valid, contract, request)).not.toThrow();
    const largerBatch = atomicRequest(
      { ...plan(), maxIterations: 1000 },
      1n,
      1000n,
      5000000000000n,
      5n,
    );
    expect(scValToNative(largerBatch).max_iterations).toBe(1000);
    expect(() => assertAtomicOperation(valid, contract, largerBatch)).toThrow(/operation differs/);
    const extra = create()
      .addOperation(op)
      .addOperation(new Contract(contract).call("nonce"))
      .setTimebounds(0, 1000)
      .build();
    expect(() => assertAtomicOperation(extra, contract, request)).toThrow(/operation differs/);
    const missingAuth = create()
      .addOperation(new Contract(contract).call("execute", request))
      .setTimebounds(0, 1000)
      .build();
    expect(() => assertAtomicOperation(missingAuth, contract, request)).toThrow(
      /operation differs/,
    );
  });
  it("budgets one fee and encodes the fee reserve into the on-chain profit floor", () => {
    const p = plan();
    const request = atomicRequest(p, 1n, 1000n, 5000000000000n, 5n);
    const decoded = scValToNative(request);
    expect(decoded.minimum_profit).toBe(14n);
    expect(decoded.nonce).toBe(1n);
    expect(decoded.max_iterations).toBe(1);
    const auth = atomicAuthorization(contract, request);
    expect(auth.rootInvocation().subInvocations()).toHaveLength(0);
    const input = {
      settlementInput: p.settlementInput,
      redemptionAmount: p.redemptionAmount,
      buyQuote: p.buyQuote,
      sellQuote: p.initialSellQuote,
      maximumFeePerTransactionStroops: 10n,
      minimumProfitBaseUnits: 1n,
    };
    expect(
      evaluateCycleEconomics({ ...input, transactionCount: 1 }).plan.maximumFeeReserveSettlement,
    ).toBe(3n);
    expect(evaluateCycleEconomics(input).plan.maximumFeeReserveSettlement).toBe(9n);
  });
  it("rejects malformed or inconsistent receipts", () => {
    expect(parseAtomicReceipt(receipt)).toEqual(receipt);
    expect(() => parseAtomicReceipt({ ...receipt, profit: 51n })).toThrow(/inconsistent/);
    expect(() => parseAtomicReceipt({ ...receipt, nonce: 1 })).toThrow(/nonce/);
  });
  it("does not release an absent transaction before its deadline", async () => {
    const f = setup();
    const store = new AtomicStore(f.path, "scope");
    store.saveSigned(f.attempt);
    vi.mocked(getTransactionAcrossRpc).mockResolvedValue({
      status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      latestLedgerCloseTime: 999,
      txHash: f.attempt.hash,
      latestLedger: 40,
      oldestLedger: 1,
      oldestLedgerCloseTime: 1,
    } as Awaited<ReturnType<typeof getTransactionAcrossRpc>>);
    expect(await f.executor.reconcile(f.attempt, store)).toBe("pending");
    expect(store.pending()).not.toBeNull();
    store.close();
  });
  it("requires both unconsumed source sequence and nonce before releasing an expired attempt", async () => {
    const f = setup();
    const store = new AtomicStore(f.path, "scope");
    store.saveSigned(f.attempt);
    vi.mocked(getTransactionAcrossRpc).mockResolvedValue({
      status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      latestLedgerCloseTime: 1001,
      latestLedger: 42,
      txHash: f.attempt.hash,
      oldestLedger: 1,
      oldestLedgerCloseTime: 1,
    } as Awaited<ReturnType<typeof getTransactionAcrossRpc>>);
    vi.mocked(getMaximumAccountSequenceAcrossRpc).mockResolvedValue(1n);
    const read = vi.spyOn(f.executor, "read").mockResolvedValue(1n);
    await expect(f.executor.reconcile(f.attempt, store)).rejects.toThrow(/ambiguous/);
    expect(store.pending()).not.toBeNull();
    read.mockResolvedValue(0n);
    expect(await f.executor.reconcile(f.attempt, store)).toBe("expired");
    store.close();
  });
  it("never rebroadcasts when execution is disabled", async () => {
    const f = setup();
    const send = vi.spyOn(f.executor.server, "sendTransaction");
    await expect(f.executor.submit(f.attempt)).rejects.toThrow(/execution gates/);
    expect(send).not.toHaveBeenCalled();
  });
  it("rejects a signed envelope with a different hash before broadcasting", async () => {
    const f = setup();
    Object.assign(f.config.runtime, {
      executionEnabled: true,
      submitEnabled: true,
      allowTestnetExecution: true,
      cycleExecutionEnabled: true,
    });
    const tx = new TransactionBuilder(new Account(f.key.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(new Contract(contract).call("nonce"))
      .setTimebounds(0, 1000)
      .build();
    tx.sign(f.key);
    const send = vi.spyOn(f.executor.server, "sendTransaction");
    await expect(f.executor.submit({ ...f.attempt, envelope: tx.toXDR() })).rejects.toThrow(
      /integrity/,
    );
    expect(send).not.toHaveBeenCalled();
  });
});

describe("atomic review regression checks", () => {
  const enable = (f: ReturnType<typeof setup>) =>
    Object.assign(f.config.runtime, {
      executionEnabled: true,
      submitEnabled: true,
      allowTestnetExecution: true,
      cycleExecutionEnabled: true,
    });

  it("applies the configured lower excess limit and rounds the margin floor up", () => {
    const p = plan();
    Object.assign(p, {
      sizing: { policy: { maximumExcessStarUsdBps: "100", minimumProfitBps: "501" } },
    });
    const value = scValToNative(atomicRequest(p, 1n, 1000n, 5000000000000n, 5n));
    expect(value.maximum_excess).toBe(1n);
    expect(value.minimum_profit).toBe(15n); // 9 fee reserve + ceil(100 * 501 / 10000).
  });

  it.each([
    "settlement_spent",
    "stablecoin_bought",
    "stablecoin_redeemed",
    "collateral_received",
    "nonce",
  ])("rejects a zero %s in a receipt", (field) => {
    expect(() => parseAtomicReceipt({ ...receipt, [field]: 0n })).toThrow(/invalid/);
  });

  it("rejects receipt integers outside the contract ABI", () => {
    expect(() => parseAtomicReceipt({ ...receipt, nonce: 1n << 64n })).toThrow(/nonce/);
    expect(() => parseAtomicReceipt({ ...receipt, collateral_fee: 1n << 127n })).toThrow(
      /collateral_fee/,
    );
  });

  it("does not accept a valid signature for a different function on recovery", async () => {
    const f = setup();
    enable(f);
    const request = atomicRequest(plan(), 1n, 1000n, 5000000000000n, 5n);
    const transaction = new TransactionBuilder(new Account(f.key.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(new Contract(contract).call("withdraw", request))
      .setTimebounds(0, 1000)
      .build();
    transaction.sign(f.key);
    const send = vi.spyOn(f.executor.server, "sendTransaction");
    await expect(
      f.executor.submit({
        ...f.attempt,
        hash: transaction.hash().toString("hex"),
        envelope: transaction.toXDR(),
      }),
    ).rejects.toThrow(/operation differs/);
    expect(send).not.toHaveBeenCalled();
  });

  it("binds the saved request to the journal before any lookup or broadcast", async () => {
    const f = setup();
    enable(f);
    const attempt = { ...f.attempt, planJson: atomicJson({ ...plan(), redemptionAmount: 101n }) };
    const store = new AtomicStore(f.path, "scope");
    store.saveSigned(attempt);
    await expect(f.executor.reconcile(attempt, store)).rejects.toThrow(
      /differs from the journal plan/,
    );
    expect(getTransactionAcrossRpc).not.toHaveBeenCalled();
    const send = vi.spyOn(f.executor.server, "sendTransaction");
    await expect(f.executor.submit(attempt)).rejects.toThrow(/differs from the journal plan/);
    expect(send).not.toHaveBeenCalled();
    store.close();
  });

  it("requires the confirmed redemption amounts to satisfy the whole signed request", async () => {
    const f = setup();
    const store = new AtomicStore(f.path, "scope");
    store.saveSigned(f.attempt);
    vi.mocked(getTransactionAcrossRpc).mockResolvedValue({
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      envelopeXdr: xdr.TransactionEnvelope.fromXDR(f.attempt.envelope, "base64"),
      returnValue: nativeToScVal({ ...receipt, stablecoin_redeemed: 99n }),
    } as Awaited<ReturnType<typeof getTransactionAcrossRpc>>);
    await expect(f.executor.reconcile(f.attempt, store)).rejects.toThrow(/signed request/);
    expect(store.pending()).not.toBeNull();
    store.close();
  });

  it("rejects different RPC envelope bytes even if a receipt looks valid", async () => {
    const f = setup();
    const store = new AtomicStore(f.path, "scope");
    store.saveSigned(f.attempt);
    vi.mocked(getTransactionAcrossRpc).mockResolvedValue({
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      envelopeXdr: { toXDR: () => "wrong-envelope" },
    } as unknown as Awaited<ReturnType<typeof getTransactionAcrossRpc>>);
    await expect(f.executor.reconcile(f.attempt, store)).rejects.toThrow(/envelope differs/);
    expect(store.pending()).not.toBeNull();
    store.close();
  });

  it("broadcasts only the verified saved envelope", async () => {
    const f = setup();
    enable(f);
    const send = vi.spyOn(f.executor.server, "sendTransaction").mockResolvedValue({
      hash: f.attempt.hash,
      status: "PENDING",
      latestLedger: 1,
      latestLedgerCloseTime: 1,
    });
    expect(await f.executor.submit(f.attempt)).toBe("PENDING");
    expect(send.mock.calls[0]?.[0].toXDR()).toBe(f.attempt.envelope);
  });

  it("enforces the fee cap before asking the signer", async () => {
    const f = setup();
    enable(f);
    Object.assign(f.config.runtime, {
      aquarius: { quoteTtlMs: 60000, minimumProfitBaseUnits: 5n },
    });
    const sign = vi.spyOn(f.signer, "signDigest");
    const transaction = new TransactionBuilder(new Account(f.key.publicKey(), "1"), {
      fee: "10001",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(new Contract(contract).call("execute"))
      .setTimeout(60)
      .build();
    const store = new AtomicStore(f.path, "scope");
    await expect(
      f.executor.signAndPersist(
        { transaction, receipt, simulationLedger: 1, nonce: 1n },
        plan(),
        store,
      ),
    ).rejects.toThrow(/fee/i);
    expect(sign).not.toHaveBeenCalled();
    expect(store.pending()).toBeNull();
    store.close();
  });

  it("never submits on mainnet even if testnet gates are enabled", async () => {
    const f = setup();
    enable(f);
    f.config.deployment.networkPassphrase = Networks.PUBLIC;
    const send = vi.spyOn(f.executor.server, "sendTransaction");
    await expect(f.executor.submit(f.attempt)).rejects.toThrow(/testnet execution gates/);
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses corrupted amounts on restart instead of undercounting spend", () => {
    const f = setup();
    const store = new AtomicStore(f.path, "scope");
    store.saveSigned(f.attempt);
    store.close();
    const db = new Database(f.path);
    db.prepare("UPDATE atomic_attempts SET settlementInput='-100'").run();
    db.close();
    expect(() => new AtomicStore(f.path, "scope")).toThrow();
  });

  it("refuses a symlinked journal", () => {
    const f = setup();
    new AtomicStore(f.path, "scope").close();
    const link = join(f.dir, "alias.sqlite");
    symlinkSync(f.path, link);
    expect(() => new AtomicStore(link, "scope")).toThrow(/regular files/);
  });

  it("rejects atomic configuration that exceeds the on-chain excess limit", () => {
    const f = setup();
    Object.assign(f.config.runtime, { aquarius: { sizing: { maximumExcessStarUsdBps: 201n } } });
    const env = {
      REDEMPTION_ATOMIC_CONTRACT_ID: contract,
      REDEMPTION_ATOMIC_OWNER: f.key.publicKey(),
      REDEMPTION_ATOMIC_WASM_SHA256: "ab".repeat(32),
    };
    expect(() => loadAtomicConfig(f.config, env)).toThrow(/200 bps/);
    Object.assign(f.config.runtime, { aquarius: { sizing: { maximumExcessStarUsdBps: 100n } } });
    expect(loadAtomicConfig(f.config, env).deadlineSeconds).toBe(60);
    expect(() =>
      loadAtomicConfig(f.config, { ...env, REDEMPTION_ATOMIC_DEADLINE_SECONDS: "121" }),
    ).toThrow();
  });
});

describe("atomic deadline sampling and the pre-sign time guard", () => {
  const enable = (f: ReturnType<typeof setup>) =>
    Object.assign(f.config.runtime, {
      executionEnabled: true,
      submitEnabled: true,
      allowTestnetExecution: true,
      cycleExecutionEnabled: true,
      aquarius: { quoteTtlMs: 60000, minimumProfitBaseUnits: 5n },
    });

  it("samples the latest ledger after the slow nonce and paused reads, once, without getLedgers", async () => {
    const f = setup();
    enable(f);
    // A virtual chain clock: the slow prerequisite reads take 40 s while the chain advances.
    let chainTime = 1_800_000_000;
    const events: string[] = [];
    vi.spyOn(f.executor.server, "getAccount").mockResolvedValue(
      new Account(f.key.publicKey(), "1"),
    );
    vi.spyOn(f.executor, "read").mockImplementation(async (_contract, method) => {
      events.push(`read:${method}`);
      await new Promise((done) => setImmediate(done)); // the read is slow: the chain moves meanwhile
      if (method === "nonce") chainTime += 40;
      return method === "nonce" ? 0n : false;
    });
    // The recorded raw response goes through the SDK's real getLatestLedger parser.
    const latest = vi.spyOn(f.executor.server, "_getLatestLedger").mockImplementation(async () => {
      events.push("getLatestLedger");
      return {
        ...readProtocol30GetLatestLedgerBody().result,
        protocolVersion: "30",
        closeTime: String(chainTime),
      };
    });
    const getLedgers = vi.spyOn(f.executor.server, "getLedgers");
    const maxTimes: (string | undefined)[] = [];
    vi.spyOn(f.executor.server, "simulateTransaction").mockImplementation(async (transaction) => {
      if (transaction instanceof Transaction) maxTimes.push(transaction.timeBounds?.maxTime);
      throw new AtomicSimulationError("stop after the time bounds are built");
    });
    await expect(f.executor.prepare(plan())).rejects.toThrow(/stop after/);
    expect(latest).toHaveBeenCalledTimes(1);
    expect(getLedgers).not.toHaveBeenCalled();
    expect(events.at(-1)).toBe("getLatestLedger");
    // Deadline = close time after the reads + 60 s, so the whole window is left to sign and submit.
    expect(maxTimes).toEqual([String(1_800_000_040 + 60)]);
  });

  it("throws a typed deadline error when too little time remains and nothing is signed", async () => {
    const f = setup();
    enable(f);
    const sign = vi.spyOn(f.signer, "signDigest");
    const soon = Math.floor(Date.now() / 1000) + 3;
    const transaction = new TransactionBuilder(new Account(f.key.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(new Contract(contract).call("execute"))
      .setTimebounds(0, soon)
      .build();
    const store = new AtomicStore(f.path, "scope");
    const error = await f.executor
      .signAndPersist({ transaction, receipt, simulationLedger: 1, nonce: 1n }, plan(), store)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AtomicDeadlineTooCloseError);
    expect(sign).not.toHaveBeenCalled();
    expect(store.pending()).toBeNull();
    store.close();
  });

  it("still sees a validity window eaten by waiting: the guard reads the wall clock, not the sampling", async () => {
    // A request waiting in the RPC limiter (at most 10 s per execution request, by configuration)
    // delays signing without touching the transaction's fixed deadline. 26 s after a 30 s window
    // began, 4 s remain: under the 5 s the guard requires, so nothing is signed.
    const f = setup();
    enable(f);
    const sign = vi.spyOn(f.signer, "signDigest");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const transaction = new TransactionBuilder(new Account(f.key.publicKey(), "1"), {
        fee: "100",
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(new Contract(contract).call("execute"))
        .setTimebounds(0, Math.floor(Date.now() / 1000) + 30)
        .build();
      vi.setSystemTime(Date.now() + 26_000);
      const store = new AtomicStore(f.path, "scope");
      const error = await f.executor
        .signAndPersist({ transaction, receipt, simulationLedger: 1, nonce: 1n }, plan(), store)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AtomicDeadlineTooCloseError);
      expect(sign).not.toHaveBeenCalled();
      expect(store.pending()).toBeNull();
      store.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a wrong source a plain, non-retryable error", async () => {
    const f = setup();
    enable(f);
    const sign = vi.spyOn(f.signer, "signDigest");
    const transaction = new TransactionBuilder(new Account(Keypair.random().publicKey(), "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(new Contract(contract).call("execute"))
      .setTimebounds(0, Math.floor(Date.now() / 1000) + 60)
      .build();
    const store = new AtomicStore(f.path, "scope");
    const error = await f.executor
      .signAndPersist({ transaction, receipt, simulationLedger: 1, nonce: 1n }, plan(), store)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AtomicDeadlineTooCloseError);
    expect(error).toMatchObject({
      message: expect.stringMatching(/source, signatures or time bounds/),
    });
    expect(sign).not.toHaveBeenCalled();
    store.close();
  });

  it("treats missing or unbounded time bounds as invalid, not as a clock problem", async () => {
    const f = setup();
    enable(f);
    const transaction = new TransactionBuilder(new Account(f.key.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(new Contract(contract).call("execute"))
      .setTimeout(TimeoutInfinite)
      .build();
    const store = new AtomicStore(f.path, "scope");
    const error = await f.executor
      .signAndPersist({ transaction, receipt, simulationLedger: 1, nonce: 1n }, plan(), store)
      .catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(AtomicDeadlineTooCloseError);
    store.close();
  });
});
