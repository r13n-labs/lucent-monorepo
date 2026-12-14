import { createHash } from "node:crypto";

import {
  Keypair,
  Operation,
  SorobanDataBuilder,
  type Transaction,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";

import type { NormalizedDeployment } from "../../shared/config/deployment-types.js";
import type { FeePolicy } from "../../shared/domain/transaction-policy.js";
import {
  FeeCapExceededError,
  assertFeeCap,
  chooseInclusionFee,
} from "../../shared/domain/transaction-policy.js";
import { ledgerCloseTime } from "../../shared/stellar/ledger-time.js";
import { type TtlRestorationPlan, ttlRestorationFingerprint } from "../domain/restoration-plan.js";

export type TtlRestorationRpc = Pick<
  rpc.Server,
  "getAccount" | "getLatestLedger" | "getFeeStats" | "simulateTransaction"
>;

export type StellarTtlRestorationPlannerOptions = {
  feePolicy: FeePolicy;
  transactionTimeoutSeconds: number;
  maxKeysPerTransaction: number;
  maxFootprintBytes: number;
};

export type RestorationTransactionScope = {
  sourceAccount: string;
  networkPassphrase: string;
  sourceSequence: bigint;
  minTime: bigint;
  maxTime: bigint;
  totalFee: bigint;
  ledgerKeys: readonly string[];
};

export type PreparedTtlRestorationPlan = {
  mode: "restoration-plan-only";
  fingerprint: string;
  targetIds: string[];
  ledgerKeyHashes: string[];
  footprintBytes: number;
  sourceAccount: string;
  sourceSequence: bigint;
  minTime: bigint;
  maxTime: bigint;
  inclusionFee: bigint;
  resourceFee: bigint;
  totalFee: bigint;
  simulationLedger: bigint;
  stateChangeCount: number;
  transactionHash: string;
  signingAvailable: false;
  submissionAvailable: false;
};

export class TtlRestorationPreparationError extends Error {
  constructor(
    message: string,
    readonly classification:
      | "invalid_scope"
      | "simulation_rejected"
      | "unexpected_restoration_preamble"
      | "fee_cap_exceeded",
  ) {
    super(message);
    this.name = "TtlRestorationPreparationError";
  }
}

function invalidScope(message: string): never {
  throw new TtlRestorationPreparationError(message, "invalid_scope");
}

function canonicalKeys(values: readonly string[]): string[] {
  const sorted = [...values].sort();
  if (new Set(sorted).size !== sorted.length) {
    invalidScope("TTL restoration footprint contains duplicate keys");
  }
  return sorted;
}

function strictLedgerKeyBytes(value: string): Buffer {
  const decoded = Buffer.from(value, "base64");
  if (decoded.length === 0 || decoded.toString("base64") !== value) {
    invalidScope("TTL restoration plan contains invalid ledger-key XDR");
  }
  return decoded;
}

export function assertRestorationTransactionScope(
  transaction: Transaction,
  expected: RestorationTransactionScope,
): void {
  if (transaction.source !== expected.sourceAccount)
    invalidScope("TTL restoration source account changed");
  if (transaction.networkPassphrase !== expected.networkPassphrase) {
    invalidScope("TTL restoration network passphrase changed");
  }
  if (BigInt(transaction.sequence) !== expected.sourceSequence) {
    invalidScope("TTL restoration source sequence changed");
  }
  if (BigInt(transaction.fee) !== expected.totalFee) invalidScope("TTL restoration fee changed");
  if (
    !transaction.timeBounds ||
    BigInt(transaction.timeBounds.minTime) !== expected.minTime ||
    BigInt(transaction.timeBounds.maxTime) !== expected.maxTime
  ) {
    invalidScope("TTL restoration time bounds changed");
  }
  if (transaction.signatures.length !== 0) {
    invalidScope("TTL restoration planner must return an unsigned transaction");
  }
  if (transaction.operations.length !== 1) {
    invalidScope("TTL restoration must contain exactly one operation");
  }
  const operation = transaction.operations[0];
  if (!operation || operation.type !== "restoreFootprint") {
    invalidScope("TTL restoration operation is not RestoreFootprintOp");
  }
  if (operation.source) invalidScope("TTL restoration operation has an unexpected source");

  const extension = transaction.toEnvelope().v1().tx().ext();
  if (extension.switch() !== 1) invalidScope("TTL restoration has no Soroban transaction data");
  const transactionData = extension.sorobanData();
  if (
    transactionData.ext().switch() === 1 &&
    transactionData.ext().resourceExt().archivedSorobanEntries().length > 0
  ) {
    invalidScope("manual TTL restoration must not contain an automatic restore list");
  }
  const footprint = transactionData.resources().footprint();
  if (footprint.readOnly().length !== 0) {
    invalidScope("TTL restoration footprint must be read-write only");
  }
  const actualKeys = canonicalKeys(footprint.readWrite().map((key) => key.toXDR("base64")));
  const expectedKeys = canonicalKeys(expected.ledgerKeys);
  if (
    actualKeys.length !== expectedKeys.length ||
    actualKeys.some((value, index) => value !== expectedKeys[index])
  ) {
    invalidScope("TTL restoration footprint changed");
  }
}

function ledgerKeyHash(value: string): string {
  return createHash("sha256").update(Buffer.from(value, "base64")).digest("hex");
}

export class StellarTtlRestorationPlanner {
  constructor(
    private readonly deployment: NormalizedDeployment,
    private readonly server: TtlRestorationRpc,
    private readonly sourceAccount: string,
    private readonly options: StellarTtlRestorationPlannerOptions,
  ) {
    try {
      Keypair.fromPublicKey(sourceAccount);
    } catch {
      throw new Error("TTL restoration source must be an Ed25519 Stellar account");
    }
    if (
      !Number.isInteger(options.transactionTimeoutSeconds) ||
      options.transactionTimeoutSeconds < 1 ||
      options.transactionTimeoutSeconds > 3_600
    ) {
      throw new Error("TTL restoration transaction timeout must be between 1 and 3600 seconds");
    }
    if (!Number.isInteger(options.maxKeysPerTransaction) || options.maxKeysPerTransaction < 1) {
      throw new Error("TTL restoration key limit must be a positive integer");
    }
    if (!Number.isInteger(options.maxFootprintBytes) || options.maxFootprintBytes < 1) {
      throw new Error("TTL restoration footprint limit must be a positive integer");
    }
  }

  async prepare(plan: TtlRestorationPlan): Promise<PreparedTtlRestorationPlan> {
    this.#assertPlanIntegrity(plan);
    const [account, feeStats] = await Promise.all([
      this.server.getAccount(this.sourceAccount),
      this.options.feePolicy.percentile ? this.server.getFeeStats() : Promise.resolve(null),
    ]);
    // Sampled after the prerequisite reads, as late as before the single-observation change: the
    // deadline is this close time plus the timeout, so time spent on slower reads must not shorten it.
    const latestLedger = await this.server.getLatestLedger();
    if (BigInt(latestLedger.sequence) < plan.latestLedger) {
      invalidScope("TTL restoration simulation RPC predates the audit ledger");
    }
    const percentile = this.options.feePolicy.percentile;
    const networkFee =
      percentile && feeStats ? BigInt(feeStats.sorobanInclusionFee[percentile]) : null;
    const inclusionFee = chooseInclusionFee(this.options.feePolicy, networkFee);
    const maximumTime =
      ledgerCloseTime(latestLedger) + BigInt(this.options.transactionTimeoutSeconds);
    const ledgerKeys = plan.targets.map((target) => {
      try {
        return xdr.LedgerKey.fromXDR(target.ledgerKeyXdr, "base64");
      } catch {
        throw new TtlRestorationPreparationError(
          `TTL restoration target ${target.id} has invalid ledger-key XDR`,
          "invalid_scope",
        );
      }
    });
    const baseTransaction = new TransactionBuilder(account, {
      fee: inclusionFee.toString(),
      networkPassphrase: this.deployment.networkPassphrase,
    })
      .setSorobanData(new SorobanDataBuilder().setReadOnly([]).setReadWrite(ledgerKeys).build())
      .addOperation(Operation.restoreFootprint({}))
      .setTimebounds(0, Number(maximumTime))
      .build();
    const simulation = await this.server.simulateTransaction(baseTransaction);
    if (rpc.Api.isSimulationRestore(simulation)) {
      throw new TtlRestorationPreparationError(
        "manual TTL restoration unexpectedly requires a separate restoration preamble",
        "unexpected_restoration_preamble",
      );
    }
    if (rpc.Api.isSimulationError(simulation)) {
      throw new TtlRestorationPreparationError(
        `TTL restoration simulation rejected: ${simulation.error}`,
        "simulation_rejected",
      );
    }
    if (BigInt(simulation.latestLedger) < plan.latestLedger) {
      invalidScope("TTL restoration simulation result predates the audit ledger");
    }
    const transaction = rpc.assembleTransaction(baseTransaction, simulation).build();
    const resourceFee = BigInt(simulation.minResourceFee);
    const totalFee = BigInt(transaction.fee);
    try {
      assertFeeCap(totalFee, this.options.feePolicy.maximumTransactionFee);
    } catch (error) {
      if (error instanceof FeeCapExceededError) {
        throw new TtlRestorationPreparationError(error.message, "fee_cap_exceeded");
      }
      throw error;
    }
    const scope = {
      sourceAccount: this.sourceAccount,
      networkPassphrase: this.deployment.networkPassphrase,
      sourceSequence: BigInt(baseTransaction.sequence),
      minTime: 0n,
      maxTime: maximumTime,
      totalFee,
      ledgerKeys: plan.targets.map((target) => target.ledgerKeyXdr),
    };
    assertRestorationTransactionScope(transaction, scope);

    return {
      mode: "restoration-plan-only",
      fingerprint: plan.fingerprint,
      targetIds: plan.targets.map((target) => target.id),
      ledgerKeyHashes: plan.targets.map((target) => ledgerKeyHash(target.ledgerKeyXdr)),
      footprintBytes: plan.footprintBytes,
      sourceAccount: this.sourceAccount,
      sourceSequence: scope.sourceSequence,
      minTime: scope.minTime,
      maxTime: scope.maxTime,
      inclusionFee,
      resourceFee,
      totalFee,
      simulationLedger: BigInt(simulation.latestLedger),
      stateChangeCount: simulation.stateChanges?.length ?? 0,
      transactionHash: transaction.hash().toString("hex"),
      signingAvailable: false,
      submissionAvailable: false,
    };
  }

  #assertPlanIntegrity(plan: TtlRestorationPlan): void {
    if (plan.targets.length === 0) throw new Error("cannot simulate an empty TTL restoration plan");
    if (plan.targets.length > this.options.maxKeysPerTransaction) {
      invalidScope("TTL restoration plan exceeds the configured key limit");
    }
    const targetIds = plan.targets.map((target) => target.id);
    if (new Set(targetIds).size !== targetIds.length) {
      invalidScope("TTL restoration plan contains duplicate target IDs");
    }
    const canonicalTargetIds = [...targetIds].sort();
    if (targetIds.some((id, index) => id !== canonicalTargetIds[index])) {
      invalidScope("TTL restoration plan is not canonically ordered");
    }
    if (plan.targets.some((target) => target.state !== "missing")) {
      invalidScope("TTL restoration plan contains a target that is not missing");
    }
    const ledgerKeys = plan.targets.map((target) => target.ledgerKeyXdr);
    if (new Set(ledgerKeys).size !== ledgerKeys.length) {
      invalidScope("TTL restoration plan contains duplicate ledger keys");
    }
    const footprintBytes = ledgerKeys.reduce(
      (total, value) => total + strictLedgerKeyBytes(value).length,
      0,
    );
    if (footprintBytes !== plan.footprintBytes) {
      invalidScope("TTL restoration plan footprint byte count changed");
    }
    if (footprintBytes > this.options.maxFootprintBytes) {
      invalidScope("TTL restoration plan exceeds the configured footprint byte limit");
    }
    if (ttlRestorationFingerprint(plan.targets) !== plan.fingerprint) {
      invalidScope("TTL restoration plan fingerprint changed");
    }
  }
}
