import { createHash } from "node:crypto";

import {
  Address,
  Contract,
  Keypair,
  Networks,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { z } from "zod";

import type { FeePolicy } from "../../shared/domain/transaction-policy.js";
import { assertFeeCap, chooseInclusionFee } from "../../shared/domain/transaction-policy.js";
import { ledgerCloseTime } from "../../shared/stellar/ledger-time.js";
import { type RpcPool, submitRpcServer } from "../../shared/stellar/rpc-pool.js";
import {
  assertResolutionRpcReady,
  getMaximumAccountSequenceAcrossRpc,
  getTransactionAcrossRpc,
} from "../../shared/stellar/transaction-resolution.js";
import type { AtomicConfig } from "../config/atomic.js";
import type { RedemptionAppConfig } from "../config/schema.js";
import { checkRedemptionResources, redemptionIterations } from "../domain/batching.js";
import type { RedemptionCyclePlan } from "../domain/cycle.js";
import { assertFreshQuote } from "../domain/sizing.js";
import type { Ed25519Signer } from "../ports/ed25519-signer.js";
import { type AtomicAttempt, type AtomicStore, atomicJson } from "../storage/atomic-store.js";
import { signDigestVerified, transactionSigningIntent } from "./ed25519-signer.js";

export type { AtomicConfig } from "../config/atomic.js";

export class AtomicSimulationError extends Error {}

/**
 * Too little time remains before the transaction deadline to sign and submit it. This is about the
 * clock only: the source, the signatures, the authorization and the plan were not found wrong, and
 * the attempt is thrown away before it is persisted or submitted, so the worker may replan from
 * fresh quotes and a fresh deadline. Source, signature and authorization failures stay plain
 * `Error`s that end the loop.
 */
export class AtomicDeadlineTooCloseError extends Error {
  constructor(message = "insufficient remaining time before the atomic transaction deadline") {
    super(message);
    this.name = "AtomicDeadlineTooCloseError";
  }
}
export type AtomicReceipt = {
  nonce: bigint;
  settlement_spent: bigint;
  stablecoin_bought: bigint;
  stablecoin_redeemed: bigint;
  collateral_received: bigint;
  collateral_fee: bigint;
  settlement_received: bigint;
  profit: bigint;
};

export function parseAtomicReceipt(value: unknown): AtomicReceipt {
  if (!value || typeof value !== "object") throw new Error("atomic result is missing");
  const receipt = value as AtomicReceipt;
  for (const field of [
    "nonce",
    "settlement_spent",
    "stablecoin_bought",
    "stablecoin_redeemed",
    "collateral_received",
    "collateral_fee",
    "settlement_received",
    "profit",
  ] as const) {
    if (
      typeof receipt[field] !== "bigint" ||
      receipt[field] < (field === "collateral_fee" ? 0n : 1n) ||
      receipt[field] > (field === "nonce" ? (1n << 64n) - 1n : (1n << 127n) - 1n)
    )
      throw new Error(`invalid atomic receipt field ${field}`);
  }
  if (
    receipt.profit <= 0n ||
    receipt.settlement_received - receipt.settlement_spent !== receipt.profit
  )
    throw new Error("atomic receipt profit is inconsistent");
  return receipt;
}

const i128 = z
  .bigint()
  .min(0n)
  .max((1n << 127n) - 1n);
const u64 = z
  .bigint()
  .min(1n)
  .max((1n << 64n) - 1n);
const requestBounds = z.object({
  nonce: u64,
  deadline: u64,
  settlement_in: i128.min(1n),
  redemption_amount: i128.min(1n),
  buy_minimum: i128.min(1n),
  maximum_excess: i128,
  maximum_fee: i128.max(100_000_000_000_000n),
  max_iterations: redemptionIterations,
  sell_minimum: i128.min(1n),
  minimum_profit: i128.min(1n),
});
const persistedAmount = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .transform(BigInt)
  .pipe(i128);
const persistedPlanBounds = z.object({
  maxIterations: redemptionIterations.optional(),
  settlementInput: persistedAmount,
  redemptionAmount: persistedAmount,
  maximumFeeReserveSettlement: persistedAmount,
  buyQuote: z.object({ minimumAmountOut: persistedAmount }),
  initialSellQuote: z.object({ minimumAmountOut: persistedAmount, swapChainXdr: z.string() }),
  sizing: z
    .object({
      policy: z.object({ maximumExcessStarUsdBps: persistedAmount }),
      executionLimits: z.object({
        minimumProfitBaseUnits: persistedAmount,
        maximumProtocolFee: persistedAmount,
      }),
    })
    .optional(),
});

function assertReceiptMatchesRequest(receipt: AtomicReceipt, request: xdr.ScVal): void {
  const bounds = requestBounds.parse(scValToNative(request));
  if (
    receipt.nonce !== bounds.nonce ||
    receipt.settlement_spent !== bounds.settlement_in ||
    receipt.stablecoin_redeemed !== bounds.redemption_amount ||
    receipt.stablecoin_bought < bounds.buy_minimum ||
    receipt.stablecoin_bought < receipt.stablecoin_redeemed ||
    receipt.stablecoin_bought - receipt.stablecoin_redeemed > bounds.maximum_excess ||
    receipt.settlement_received < bounds.sell_minimum ||
    receipt.profit < bounds.minimum_profit
  )
    throw new Error("atomic receipt does not satisfy the signed request");
}

export function atomicRequest(
  plan: RedemptionCyclePlan,
  nonce: bigint,
  deadline: bigint,
  maximumFee: bigint,
  minimumNetProfit: bigint,
): xdr.ScVal {
  const sell = plan.initialSellQuote;
  if (!sell.swapChainXdr) throw new Error("atomic redemption needs a verified sell route");
  const margin =
    (plan.settlementInput * BigInt(plan.sizing?.policy.minimumProfitBps ?? "0") + 9999n) / 10000n;
  const profitFloor = margin > minimumNetProfit ? margin : minimumNetProfit;
  const fields: Record<string, xdr.ScVal> = {
    nonce: nativeToScVal(nonce, { type: "u64" }),
    deadline: nativeToScVal(deadline, { type: "u64" }),
    settlement_in: nativeToScVal(plan.settlementInput, { type: "i128" }),
    redemption_amount: nativeToScVal(plan.redemptionAmount, { type: "i128" }),
    buy_minimum: nativeToScVal(plan.buyQuote.minimumAmountOut, { type: "i128" }),
    maximum_excess: nativeToScVal(
      (plan.redemptionAmount * BigInt(plan.sizing?.policy.maximumExcessStarUsdBps ?? "200")) /
        10000n,
      { type: "i128" },
    ),
    maximum_fee: nativeToScVal(maximumFee, { type: "i128" }),
    max_iterations: nativeToScVal(plan.maxIterations ?? 1, { type: "u32" }),
    sell_route: xdr.ScVal.fromXDR(sell.swapChainXdr, "base64"),
    sell_minimum: nativeToScVal(sell.minimumAmountOut, { type: "i128" }),
    minimum_profit: nativeToScVal(plan.maximumFeeReserveSettlement + profitFloor, {
      type: "i128",
    }),
  };
  return xdr.ScVal.scvMap(
    Object.entries(fields)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })),
  );
}

export function atomicAuthorization(
  contractId: string,
  request: xdr.ScVal,
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(contractId).toScAddress(),
          functionName: "execute",
          args: [request],
        }),
      ),
      subInvocations: [],
    }),
  });
}

export function assertAtomicOperation(
  transaction: Transaction,
  contractId: string,
  request: xdr.ScVal,
): void {
  const expected = new Contract(contractId).call("execute", request);
  expected
    .body()
    .invokeHostFunctionOp()
    .auth([atomicAuthorization(contractId, request)]);
  const operations = transaction.toEnvelope().v1().tx().operations();
  if (operations.length !== 1 || !operations[0]?.toXDR().equals(expected.toXDR())) {
    throw new Error("atomic transaction operation differs from the selected plan");
  }
}

export class AtomicExecutor {
  readonly server: rpc.Server;
  constructor(
    readonly config: RedemptionAppConfig,
    readonly atomic: AtomicConfig,
    private readonly signer: Ed25519Signer | null,
    private readonly pool: RpcPool,
    private readonly fees: FeePolicy,
    /** The process's pool for the pinned submit endpoint; see `submitRpcServer`. */
    submitRpcPool?: RpcPool,
  ) {
    this.server = submitRpcServer(submitRpcPool, {
      url: config.deployment.submitRpcUrl,
      headers: config.runtime.submitRpcHeaders,
      allowHttp: config.deployment.environment === "local",
      timeoutMs: config.runtime.submitRpcTimeoutMs,
    });
  }
  get source(): string {
    return this.signer?.publicKey ?? this.config.runtime.viewerPublicKey;
  }

  async read(contract: string, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
    const tx = new TransactionBuilder(await this.server.getAccount(this.source), {
      fee: "100",
      networkPassphrase: this.config.deployment.networkPassphrase,
    })
      .addOperation(new Contract(contract).call(method, ...args))
      .setTimeout(0)
      .build();
    const simulation = await this.server.simulateTransaction(tx);
    if (
      !rpc.Api.isSimulationSuccess(simulation) ||
      rpc.Api.isSimulationRestore(simulation) ||
      !simulation.result
    )
      throw new Error(
        `atomic ${method} read failed: ${rpc.Api.isSimulationError(simulation) ? simulation.error : "restoration or missing result"}`,
      );
    return scValToNative(simulation.result.retval) as unknown;
  }

  async verify(): Promise<void> {
    const aquarius = this.config.runtime.aquarius;
    if (!aquarius) throw new Error("atomic execution requires Aquarius configuration");
    const [wasm, actual] = await Promise.all([
      this.server.getContractWasmByContractId(this.atomic.contractId),
      this.read(this.atomic.contractId, "configuration"),
    ]);
    if (createHash("sha256").update(wasm).digest("hex") !== this.atomic.wasmHash)
      throw new Error("atomic executor Wasm differs from the configured release");
    const expected: Record<string, unknown> = {
      owner: this.atomic.owner,
      operator: this.source,
      settlement: aquarius.settlementAssetSac,
      stablecoin: this.config.deployment.starUsd.sac,
      collateral: this.config.deployment.nativeXlmSac,
      registry: this.config.deployment.collateralRegistry,
      router: aquarius.routerId,
      buy_pool: aquarius.buyPoolId,
      buy_pool_hash: Buffer.from(aquarius.buyPoolHash, "hex"),
    };
    if (!actual || typeof actual !== "object")
      throw new Error("executor configuration is malformed");
    for (const [key, value] of Object.entries(expected)) {
      const received = (actual as Record<string, unknown>)[key];
      if (
        Buffer.isBuffer(value)
          ? !Buffer.isBuffer(received) || !value.equals(received)
          : received !== value
      )
        throw new Error(`executor configuration mismatch: ${key}`);
    }
  }

  async prepare(plan: RedemptionCyclePlan): Promise<{
    transaction: Transaction;
    receipt: AtomicReceipt;
    simulationLedger: number;
    nonce: bigint;
  }> {
    const aquarius = this.config.runtime.aquarius;
    if (!aquarius) throw new Error("Aquarius configuration missing");
    const [account, nonce, paused, stats] = await Promise.all([
      this.server.getAccount(this.source),
      this.read(this.atomic.contractId, "nonce"),
      this.read(this.atomic.contractId, "paused"),
      this.fees.percentile ? this.server.getFeeStats() : Promise.resolve(null),
    ]);
    if (paused !== false) throw new Error("atomic executor is paused; owner must unpause it");
    if (typeof nonce !== "bigint") throw new Error("invalid executor nonce");
    // Sampled after the prerequisite reads, as late as before the single-observation change: the
    // deadline is this close time plus the timeout, so time spent on slower reads must not shorten it.
    const latest = await this.server.getLatestLedger();
    const deadline = ledgerCloseTime(latest) + BigInt(this.atomic.deadlineSeconds);
    const request = atomicRequest(
      plan,
      nonce + 1n,
      deadline,
      this.config.runtime.maximumFee,
      aquarius.minimumProfitBaseUnits,
    );
    const expectedAuth = atomicAuthorization(this.atomic.contractId, request);
    const fee = chooseInclusionFee(
      this.fees,
      stats && this.fees.percentile
        ? BigInt(stats.sorobanInclusionFee[this.fees.percentile])
        : null,
    );
    const base = new TransactionBuilder(account, {
      fee: fee.toString(),
      networkPassphrase: this.config.deployment.networkPassphrase,
    })
      .addOperation(new Contract(this.atomic.contractId).call("execute", request))
      .setTimebounds(0, Number(deadline))
      .build();
    const simulation = await this.server.simulateTransaction(base, { cpuInstructions: 2_000_000 });
    if (rpc.Api.isSimulationRestore(simulation))
      throw new Error("atomic state restoration required; restore dependencies before restarting");
    if (rpc.Api.isSimulationError(simulation)) checkRedemptionResources(simulation.error);
    if (
      !rpc.Api.isSimulationSuccess(simulation) ||
      rpc.Api.isSimulationRestore(simulation) ||
      !simulation.result
    ) {
      throw new AtomicSimulationError(
        `atomic simulation rejected: ${rpc.Api.isSimulationError(simulation) ? simulation.error : "state restoration required"}`,
      );
    }
    const auth = simulation.result.auth;
    if (auth.length !== 1 || !auth[0]?.toXDR().equals(expectedAuth.toXDR()))
      throw new Error("atomic simulation requested unexpected authorization");
    const receipt = parseAtomicReceipt(scValToNative(simulation.result.retval));
    assertReceiptMatchesRequest(receipt, request);
    const transaction = rpc
      .assembleTransaction(base, {
        ...simulation,
        result: { ...simulation.result, auth: [expectedAuth] },
      })
      .build();
    assertFeeCap(BigInt(transaction.fee), this.fees.maximumTransactionFee);
    assertFreshQuote(plan.buyQuote, aquarius.quoteTtlMs);
    assertFreshQuote(plan.initialSellQuote, aquarius.quoteTtlMs);
    return { transaction, receipt, simulationLedger: simulation.latestLedger, nonce: nonce + 1n };
  }

  async signAndPersist(
    prepared: Awaited<ReturnType<AtomicExecutor["prepare"]>>,
    plan: RedemptionCyclePlan,
    store: AtomicStore,
  ): Promise<AtomicAttempt> {
    if (!this.signer) throw new Error("atomic execution signer is unavailable");
    this.assertSubmissionEnabled();
    await assertResolutionRpcReady(this.pool, this.config.runtime.resolutionRpcQuorum);
    await this.signer.assertReady();
    const tx = prepared.transaction;
    const aquarius = this.config.runtime.aquarius;
    if (!aquarius) throw new Error("Aquarius configuration missing");
    assertFeeCap(BigInt(tx.fee), this.fees.maximumTransactionFee);
    assertFreshQuote(plan.buyQuote, aquarius.quoteTtlMs);
    assertFreshQuote(plan.initialSellQuote, aquarius.quoteTtlMs);
    if (
      tx.source !== this.source ||
      tx.signatures.length !== 0 ||
      tx.timeBounds?.minTime !== "0" ||
      BigInt(tx.timeBounds.maxTime) === 0n
    )
      throw new Error("atomic transaction source, signatures or time bounds are invalid");
    if (BigInt(tx.timeBounds.maxTime) <= BigInt(Math.floor(Date.now() / 1000)) + 5n)
      throw new AtomicDeadlineTooCloseError();
    assertAtomicOperation(
      tx,
      this.atomic.contractId,
      atomicRequest(
        plan,
        prepared.nonce,
        BigInt(tx.timeBounds?.maxTime ?? "0"),
        this.config.runtime.maximumFee,
        aquarius.minimumProfitBaseUnits,
      ),
    );
    const intent = transactionSigningIntent(tx, "lucent-atomic-redemption", {
      sourceAccount: this.source,
      sourceSequence: tx.sequence,
      feeStroops: tx.fee,
      minTime: "0",
      maxTime: tx.timeBounds?.maxTime ?? "0",
    });
    const signature = await signDigestVerified(this.signer, tx.hash(), intent);
    assertFreshQuote(plan.buyQuote, aquarius.quoteTtlMs);
    assertFreshQuote(plan.initialSellQuote, aquarius.quoteTtlMs);
    if (BigInt(intent.maxTime) <= BigInt(Math.floor(Date.now() / 1000)) + 5n)
      throw new AtomicDeadlineTooCloseError();
    tx.addSignature(this.source, signature.toString("base64"));
    const now = new Date().toISOString();
    const attempt: AtomicAttempt = {
      hash: tx.hash().toString("hex"),
      envelope: tx.toXDR(),
      nonce: prepared.nonce.toString(),
      sourceSequence: tx.sequence,
      maxTime: intent.maxTime,
      settlementInput: plan.settlementInput.toString(),
      state: "Signed",
      createdAt: now,
      updatedAt: now,
      planJson: atomicJson(plan),
      resultJson: null,
    };
    store.saveSigned(attempt); // FULL synchronous durable commit always precedes network submission.
    return attempt;
  }

  async reconcile(
    attempt: AtomicAttempt,
    store: AtomicStore,
  ): Promise<"pending" | "confirmed" | "failed" | "expired"> {
    const { request } = this.verifySavedAttempt(attempt);
    const observation = await getTransactionAcrossRpc(
      this.pool,
      attempt.hash,
      this.config.runtime.resolutionRpcQuorum,
    );
    if (
      observation.status !== rpc.Api.GetTransactionStatus.NOT_FOUND &&
      observation.envelopeXdr.toXDR("base64") !== attempt.envelope
    )
      throw new Error("confirmed envelope differs from the journal");
    if (observation.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      if (!observation.returnValue) throw new Error("confirmed atomic transaction has no receipt");
      const receipt = parseAtomicReceipt(scValToNative(observation.returnValue));
      assertReceiptMatchesRequest(receipt, request);
      store.finish(attempt.hash, "Confirmed", {
        receipt,
        ledger: observation.ledger,
        createdAt: observation.createdAt,
        actualFeeStroops: observation.resultXdr.feeCharged().toBigInt(),
        envelopeXdr: observation.envelopeXdr.toXDR("base64"),
        resultXdr: observation.resultXdr.toXDR("base64"),
        resultMetaXdr: observation.resultMetaXdr.toXDR("base64"),
      });
      return "confirmed";
    }
    if (observation.status === rpc.Api.GetTransactionStatus.FAILED) {
      store.finish(attempt.hash, "Failed", {
        ledger: observation.ledger,
        actualFeeStroops: observation.resultXdr.feeCharged().toBigInt(),
        result: observation.resultXdr.toXDR("base64"),
      });
      return "failed";
    }
    if (BigInt(observation.latestLedgerCloseTime) <= BigInt(attempt.maxTime)) return "pending";
    const [sequence, nonce] = await Promise.all([
      getMaximumAccountSequenceAcrossRpc(
        this.pool,
        this.source,
        this.config.runtime.resolutionRpcQuorum,
      ),
      this.read(this.atomic.contractId, "nonce"),
    ]);
    if (
      sequence >= BigInt(attempt.sourceSequence) ||
      typeof nonce !== "bigint" ||
      nonce >= BigInt(attempt.nonce)
    )
      throw new Error(
        "atomic result is ambiguous: sequence/nonce advanced but receipt is unavailable; reconcile before another cycle",
      );
    store.finish(attempt.hash, "Expired", {
      latestLedger: observation.latestLedger,
      latestLedgerCloseTime: observation.latestLedgerCloseTime,
    });
    return "expired";
  }

  async submit(attempt: AtomicAttempt): Promise<string> {
    this.assertSubmissionEnabled();
    const { tx } = this.verifySavedAttempt(attempt);
    assertFeeCap(BigInt(tx.fee), this.fees.maximumTransactionFee);
    const response = await this.server.sendTransaction(tx);
    if (response.hash !== attempt.hash)
      throw new Error("atomic submit RPC returned a different transaction hash");
    return response.status;
  }

  // Recovery checks the intended call as well as the signature: a valid signature alone
  // does not prove that this is an atomic redemption for this executor and plan.
  private verifySavedAttempt(attempt: AtomicAttempt): { tx: Transaction; request: xdr.ScVal } {
    const tx = TransactionBuilder.fromXDR(
      attempt.envelope,
      this.config.deployment.networkPassphrase,
    );
    if (
      !(tx instanceof Transaction) ||
      tx.hash().toString("hex") !== attempt.hash ||
      tx.source !== this.source ||
      tx.sequence !== attempt.sourceSequence ||
      tx.timeBounds?.minTime !== "0" ||
      tx.timeBounds?.maxTime !== attempt.maxTime ||
      tx.signatures.length !== 1 ||
      !Keypair.fromPublicKey(this.source).verify(
        tx.hash(),
        tx.signatures[0]?.signature() ?? Buffer.alloc(0),
      )
    )
      throw new Error("persisted atomic envelope integrity check failed");
    const request = tx
      .toEnvelope()
      .v1()
      .tx()
      .operations()[0]
      ?.body()
      .invokeHostFunctionOp()
      .hostFunction()
      .invokeContract()
      .args()[0];
    if (!request) throw new Error("persisted atomic request missing");
    assertAtomicOperation(tx, this.atomic.contractId, request);
    const bounds = requestBounds.parse(scValToNative(request));
    const plan = persistedPlanBounds.parse(JSON.parse(attempt.planJson));
    const maximumExcess =
      (plan.redemptionAmount * (plan.sizing?.policy.maximumExcessStarUsdBps ?? 200n)) / 10000n;
    const route = request
      .map()
      ?.find((entry) => entry.key().sym().toString() === "sell_route")
      ?.val();
    if (
      bounds.nonce.toString() !== attempt.nonce ||
      bounds.deadline.toString() !== attempt.maxTime ||
      bounds.settlement_in.toString() !== attempt.settlementInput ||
      bounds.settlement_in !== plan.settlementInput ||
      bounds.redemption_amount !== plan.redemptionAmount ||
      bounds.max_iterations !== (plan.maxIterations ?? 1) ||
      bounds.buy_minimum !== plan.buyQuote.minimumAmountOut ||
      bounds.buy_minimum < bounds.redemption_amount ||
      bounds.maximum_excess > maximumExcess ||
      bounds.maximum_excess > (bounds.redemption_amount * 200n) / 10000n ||
      bounds.sell_minimum !== plan.initialSellQuote.minimumAmountOut ||
      bounds.minimum_profit <
        plan.maximumFeeReserveSettlement +
          (plan.sizing?.executionLimits.minimumProfitBaseUnits ?? 1n) ||
      (plan.sizing && bounds.maximum_fee !== plan.sizing.executionLimits.maximumProtocolFee) ||
      route?.toXDR("base64") !== plan.initialSellQuote.swapChainXdr
    )
      throw new Error("persisted atomic request differs from the journal plan");
    return { tx, request };
  }

  private assertSubmissionEnabled(): void {
    // Includes recovery/rebroadcast. Labels alone cannot enable mainnet submission.
    if (
      this.config.deployment.environment !== "testnet" ||
      this.config.deployment.networkPassphrase !== Networks.TESTNET ||
      !this.config.runtime.executionEnabled ||
      !this.config.runtime.submitEnabled ||
      !this.config.runtime.allowTestnetExecution ||
      !this.config.runtime.cycleExecutionEnabled
    )
      throw new Error("atomic submission requires all testnet execution gates");
  }
}
