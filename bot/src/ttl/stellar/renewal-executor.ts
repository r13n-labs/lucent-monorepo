import {
  Keypair,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";

import type { NormalizedDeployment } from "../../shared/config/deployment-types.js";
import { assertNonNegativeI128 } from "../../shared/domain/precision.js";
import type { FeePolicy } from "../../shared/domain/transaction-policy.js";
import {
  FeeCapExceededError,
  assertFeeCap,
  chooseInclusionFee,
} from "../../shared/domain/transaction-policy.js";
import { safeJson } from "../../shared/serialization/json.js";
import { ledgerCloseTime } from "../../shared/stellar/ledger-time.js";
import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import { submitRpcServer } from "../../shared/stellar/rpc-pool.js";
import {
  resolveTransaction,
  submitTransaction,
  decodePersistedTransaction,
} from "../../shared/stellar/transaction-lifecycle.js";
import { assertResolutionRpcReady } from "../../shared/stellar/transaction-resolution.js";
import type { TtlRenewalAttempt } from "../domain/renewal-attempt.js";
import type { TtlRenewalBatch } from "../domain/renewal-plan.js";
import type {
  PreparedTtlRenewal,
  SignedTtlRenewal,
  TtlRenewalExecutor,
  TtlRenewalResolution,
  TtlRenewalSubmission,
} from "../ports/renewal-executor.js";
import {
  TtlRenewalEnvelopeIntegrityError,
  TtlRenewalPreparationError,
} from "../ports/renewal-executor.js";
import type { TtlSigner, TtlSigningIntent } from "../ports/ttl-signer.js";

type PreparedInternal = {
  baseTransaction: Transaction;
  simulation: rpc.Api.SimulateTransactionSuccessResponse;
};

export type StellarTtlRenewalExecutorOptions = {
  deployment: NormalizedDeployment;
  signer: TtlSigner | null;
  sourcePublicKey: string;
  submitHeaders: Record<string, string>;
  feePolicy: FeePolicy;
  transactionTimeoutSeconds: number;
  submitRpcTimeoutMs: number;
  /** The process's pool for the pinned submit endpoint; see `submitRpcServer`. */
  submitRpcPool?: RpcPool;
  resolutionRpcPool?: RpcPool;
  resolutionRpcQuorum?: number;
};

export type RenewalTransactionScope = {
  sourceAccount: string;
  networkPassphrase: string;
  sourceSequence: bigint;
  minTime: bigint;
  maxTime: bigint;
  totalFee: bigint;
  extendTo: number;
  ledgerKeys: readonly string[];
  signatureCount: number;
};

function canonicalKeys(values: readonly string[]): string[] {
  const sorted = [...values].sort();
  if (new Set(sorted).size !== sorted.length) {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal footprint contains duplicate keys");
  }
  return sorted;
}

export function assertTtlTargetBelowNetworkMaximum(
  targetLedgers: number,
  networkMaximumTtl: number,
): void {
  if (targetLedgers >= networkMaximumTtl) {
    throw new TtlRenewalPreparationError(
      `TTL target ${targetLedgers} must be below network maximum ${networkMaximumTtl}`,
      "network_ttl_limit",
    );
  }
}

function transactionResultSummary(result: xdr.TransactionResult | undefined): string | null {
  if (!result) return null;
  const transaction = result.result();
  const parts: string[] = [transaction.switch().name];
  if (transaction.switch() !== xdr.TransactionResultCode.txFailed()) return parts[0] ?? null;
  for (const operation of transaction.results()) {
    parts.push(operation.switch().name);
    if (operation.switch() !== xdr.OperationResultCode.opInner()) continue;
    const inner = operation.tr();
    parts.push(inner.switch().name);
    if (inner.switch() === xdr.OperationType.extendFootprintTtl()) {
      parts.push(inner.extendFootprintTtlResult().switch().name);
    }
  }
  return parts.join("/");
}

export function assertRenewalTransactionScope(
  transaction: Transaction,
  expected: RenewalTransactionScope,
): void {
  if (transaction.networkPassphrase !== expected.networkPassphrase) {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal network passphrase changed");
  }
  if (transaction.source !== expected.sourceAccount) {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal source account changed");
  }
  if (BigInt(transaction.sequence) !== expected.sourceSequence) {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal source sequence changed");
  }
  if (BigInt(transaction.fee) !== expected.totalFee) {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal fee changed");
  }
  if (
    !transaction.timeBounds ||
    BigInt(transaction.timeBounds.minTime) !== expected.minTime ||
    BigInt(transaction.timeBounds.maxTime) !== expected.maxTime
  ) {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal time bounds changed");
  }
  if (transaction.signatures.length !== expected.signatureCount) {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal signature count changed");
  }
  if (transaction.operations.length !== 1) {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal must contain exactly one operation");
  }
  const operation = transaction.operations[0];
  if (!operation || operation.type !== "extendFootprintTtl") {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal operation is not ExtendFootprintTTLOp");
  }
  if (operation.source || operation.extendTo !== expected.extendTo) {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal operation scope changed");
  }
  const extension = transaction.toEnvelope().v1().tx().ext();
  if (extension.switch() !== 1) {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal has no Soroban transaction data");
  }
  const transactionData = extension.sorobanData();
  if (
    transactionData.ext().switch() === 1 &&
    transactionData.ext().resourceExt().archivedSorobanEntries().length > 0
  ) {
    throw new TtlRenewalEnvelopeIntegrityError(
      "TTL renewal must not automatically restore archived entries",
    );
  }
  const footprint = transactionData.resources().footprint();
  if (footprint.readWrite().length !== 0) {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal footprint must be read-only");
  }
  const actualKeys = canonicalKeys(footprint.readOnly().map((key) => key.toXDR("base64")));
  const expectedKeys = canonicalKeys(expected.ledgerKeys);
  if (
    actualKeys.length !== expectedKeys.length ||
    actualKeys.some((value, index) => value !== expectedKeys[index])
  ) {
    throw new TtlRenewalEnvelopeIntegrityError("TTL renewal footprint changed");
  }
}

export class StellarTtlRenewalExecutor implements TtlRenewalExecutor {
  readonly sourceAccount: string;
  readonly #server: rpc.Server;

  constructor(private readonly options: StellarTtlRenewalExecutorOptions) {
    this.sourceAccount = options.sourcePublicKey;
    if (options.signer && options.signer.publicKey !== this.sourceAccount) {
      throw new Error("TTL signer does not match the configured source account");
    }
    const url = new URL(options.deployment.submitRpcUrl);
    this.#server = submitRpcServer(options.submitRpcPool, {
      url: url.toString(),
      allowHttp: url.protocol === "http:",
      headers: options.submitHeaders,
      timeoutMs: options.submitRpcTimeoutMs,
    });
  }

  async getSignerBalance(): Promise<bigint> {
    const accountId = Keypair.fromPublicKey(this.sourceAccount).xdrAccountId();
    const ledgerKey = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
    const entry = await this.#server.getLedgerEntry(ledgerKey);
    if (entry.val.switch() !== xdr.LedgerEntryType.account()) {
      throw new Error("TTL signer is not a Stellar account");
    }
    const balance = entry.val.account().balance().toBigInt();
    assertNonNegativeI128(balance, "TTL signer balance");
    return balance;
  }

  async prepare(batch: TtlRenewalBatch): Promise<PreparedTtlRenewal> {
    if (batch.targets.length === 0) throw new Error("cannot prepare an empty TTL renewal batch");
    const [account, feeStats, networkMaximumTtl] = await Promise.all([
      this.#server.getAccount(this.sourceAccount),
      this.options.feePolicy.percentile ? this.#server.getFeeStats() : Promise.resolve(null),
      this.#networkMaximumTtl(),
    ]);
    assertTtlTargetBelowNetworkMaximum(batch.extendTo, networkMaximumTtl);
    // Sampled after the prerequisite reads, as late as before the single-observation change: the
    // deadline is this close time plus the timeout, so time spent on slower reads must not shorten it.
    const latestLedger = await this.#server.getLatestLedger();
    const percentile = this.options.feePolicy.percentile;
    const networkFee =
      feeStats && percentile ? BigInt(feeStats.sorobanInclusionFee[percentile]) : null;
    const inclusionFee = chooseInclusionFee(this.options.feePolicy, networkFee);
    const maximumTime =
      ledgerCloseTime(latestLedger) + BigInt(this.options.transactionTimeoutSeconds);
    const ledgerKeys = batch.targets.map((target) =>
      xdr.LedgerKey.fromXDR(target.ledgerKeyXdr, "base64"),
    );
    const sorobanData = new SorobanDataBuilder().setReadOnly(ledgerKeys).setReadWrite([]).build();
    const baseTransaction = new TransactionBuilder(account, {
      fee: inclusionFee.toString(),
      networkPassphrase: this.options.deployment.networkPassphrase,
    })
      .setSorobanData(sorobanData)
      .addOperation(Operation.extendFootprintTtl({ extendTo: batch.extendTo }))
      .setTimebounds(0, Number(maximumTime))
      .build();
    const simulation = await this.#server.simulateTransaction(baseTransaction);
    if (rpc.Api.isSimulationRestore(simulation)) {
      throw new TtlRenewalPreparationError(
        "TTL renewal simulation requires state restoration",
        "state_restoration_required",
      );
    }
    if (rpc.Api.isSimulationError(simulation)) {
      const resourceLimit = /resource|limit|footprint|exceeded/i.test(simulation.error);
      throw new TtlRenewalPreparationError(
        `TTL renewal simulation rejected: ${simulation.error}`,
        resourceLimit ? "resource_limit_exceeded" : "simulation_rejected",
      );
    }
    const assembled = rpc.assembleTransaction(baseTransaction, simulation).build();
    const resourceFee = BigInt(simulation.minResourceFee);
    const totalFee = BigInt(assembled.fee);
    try {
      assertFeeCap(totalFee, this.options.feePolicy.maximumTransactionFee);
    } catch (error) {
      if (error instanceof FeeCapExceededError) {
        throw new TtlRenewalPreparationError(error.message, "fee_cap_exceeded");
      }
      throw error;
    }
    assertRenewalTransactionScope(assembled, {
      sourceAccount: this.sourceAccount,
      networkPassphrase: this.options.deployment.networkPassphrase,
      sourceSequence: BigInt(baseTransaction.sequence),
      minTime: 0n,
      maxTime: maximumTime,
      totalFee,
      extendTo: batch.extendTo,
      ledgerKeys: batch.targets.map((target) => target.ledgerKeyXdr),
      signatureCount: 0,
    });
    return {
      batch,
      networkMaximumTtl,
      simulationLedger: BigInt(simulation.latestLedger),
      simulationResultJson: safeJson({
        status: "success",
        latestLedger: simulation.latestLedger,
        targetCount: batch.targets.length,
        footprintBytes: batch.footprintBytes,
        readOnlyKeys: simulation.transactionData.getReadOnly().length,
        readWriteKeys: simulation.transactionData.getReadWrite().length,
        stateChanges: simulation.stateChanges?.length ?? 0,
      }),
      sourceSequence: BigInt(baseTransaction.sequence),
      minTime: 0n,
      maxTime: maximumTime,
      inclusionFee,
      resourceFee,
      totalFee,
      internal: { baseTransaction, simulation } satisfies PreparedInternal,
    };
  }

  async sign(prepared: PreparedTtlRenewal): Promise<SignedTtlRenewal> {
    const signer = this.options.signer;
    if (!signer) throw new Error("TTL signer is unavailable");
    const internal = prepared.internal as Partial<PreparedInternal>;
    if (!(internal.baseTransaction instanceof Transaction) || !internal.simulation) {
      throw new Error("prepared TTL renewal payload is invalid");
    }
    if (this.options.resolutionRpcPool) {
      await assertResolutionRpcReady(
        this.options.resolutionRpcPool,
        this.options.resolutionRpcQuorum ?? 1,
      );
    }
    await signer.assertReady();
    const transaction = rpc
      .assembleTransaction(internal.baseTransaction, internal.simulation)
      .build();
    const scope: RenewalTransactionScope = {
      sourceAccount: signer.publicKey,
      networkPassphrase: this.options.deployment.networkPassphrase,
      sourceSequence: prepared.sourceSequence,
      minTime: prepared.minTime,
      maxTime: prepared.maxTime,
      totalFee: prepared.totalFee,
      extendTo: prepared.batch.extendTo,
      ledgerKeys: prepared.batch.targets.map((target) => target.ledgerKeyXdr),
      signatureCount: 0,
    };
    assertRenewalTransactionScope(transaction, scope);
    const transactionHash = transaction.hash();
    const intent: TtlSigningIntent = {
      kind: "transaction",
      purpose: "lucent-ttl-renewal",
      sourceAccount: signer.publicKey,
      networkPassphrase: transaction.networkPassphrase,
      unsignedEnvelopeXdr: transaction.toXDR(),
      transactionHash: transactionHash.toString("hex"),
      sourceSequence: prepared.sourceSequence.toString(),
      feeStroops: prepared.totalFee.toString(),
      minTime: prepared.minTime.toString(),
      maxTime: prepared.maxTime.toString(),
      extendTo: prepared.batch.extendTo,
      readOnlyLedgerKeys: canonicalKeys(scope.ledgerKeys),
    };
    const signature = Buffer.from(await signer.signDigest(transactionHash, intent));
    if (
      signature.length !== 64 ||
      !Keypair.fromPublicKey(signer.publicKey).verify(transactionHash, signature)
    ) {
      throw new Error("TTL signer returned a signature that does not verify");
    }
    transaction.addSignature(signer.publicKey, signature.toString("base64"));
    return {
      envelopeXdr: transaction.toXDR(),
      transactionHash: transactionHash.toString("hex"),
    };
  }

  async submit(attempt: TtlRenewalAttempt): Promise<TtlRenewalSubmission> {
    if (
      !attempt.signedEnvelopeXdr ||
      !attempt.transactionHash ||
      !attempt.sourceSequence ||
      attempt.minTime === null ||
      !attempt.maxTime ||
      attempt.totalFee === null
    ) {
      throw new TtlRenewalEnvelopeIntegrityError(
        "persisted TTL renewal attempt lacks signed transaction metadata",
      );
    }
    const decoded = decodePersistedTransaction(
      attempt.signedEnvelopeXdr,
      this.options.deployment.networkPassphrase,
      attempt.transactionHash,
      (message) => new TtlRenewalEnvelopeIntegrityError(message),
    );
    if (!(decoded instanceof Transaction)) {
      throw new TtlRenewalEnvelopeIntegrityError("TTL renewal envelope is a fee-bump transaction");
    }
    assertRenewalTransactionScope(decoded, {
      sourceAccount: attempt.sourceAccount,
      networkPassphrase: this.options.deployment.networkPassphrase,
      sourceSequence: attempt.sourceSequence,
      minTime: attempt.minTime,
      maxTime: attempt.maxTime,
      totalFee: attempt.totalFee,
      extendTo: attempt.extendTo,
      ledgerKeys: attempt.ledgerKeys,
      signatureCount: 1,
    });
    const signature = decoded.signatures[0];
    if (
      !signature ||
      !Keypair.fromPublicKey(attempt.sourceAccount).verify(
        decoded.hash(),
        Buffer.from(signature.signature()),
      )
    ) {
      throw new TtlRenewalEnvelopeIntegrityError(
        "persisted TTL renewal envelope signature is invalid",
      );
    }
    return submitTransaction(this.#server, decoded, transactionResultSummary);
  }

  async resolveOnce(attempt: TtlRenewalAttempt): Promise<TtlRenewalResolution> {
    return resolveTransaction<TtlRenewalResolution>(attempt, {
      server: this.#server,
      ...(this.options.resolutionRpcPool ? { pool: this.options.resolutionRpcPool } : {}),
      quorum: this.options.resolutionRpcQuorum ?? 1,
      missingExpiration: "pending",
      confirmed: (transaction) => ({
        status: "confirmed",
        ledger: BigInt(transaction.ledger),
        actualFeeStroops: transaction.resultXdr.feeCharged().toBigInt(),
      }),
      failed: (transaction) => ({
        status: "failed",
        ledger: BigInt(transaction.ledger),
        actualFeeStroops: transaction.resultXdr.feeCharged().toBigInt(),
        error: `transaction failed on chain (${transaction.resultXdr.result().switch().name})`,
      }),
    });
  }

  async #networkMaximumTtl(): Promise<number> {
    const key = xdr.LedgerKey.configSetting(
      new xdr.LedgerKeyConfigSetting({
        configSettingId: xdr.ConfigSettingId.configSettingStateArchival(),
      }),
    );
    const entry = await this.#server.getLedgerEntry(key);
    if (entry.val.switch() !== xdr.LedgerEntryType.configSetting()) {
      throw new Error("RPC returned invalid state-archival network settings");
    }
    const setting = entry.val.configSetting();
    if (setting.switch() !== xdr.ConfigSettingId.configSettingStateArchival()) {
      throw new Error("RPC returned the wrong state-archival network setting");
    }
    return setting.stateArchivalSettings().maxEntryTtl();
  }
}
