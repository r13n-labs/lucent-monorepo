import {
  Address,
  Contract,
  Keypair,
  type Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

import type {
  NormalizedBranch,
  NormalizedDeployment,
} from "../../shared/config/deployment-types.js";
import { FeeCapExceededError, assertFeeCap } from "../../shared/domain/transaction-policy.js";
import { ledgerCloseTime } from "../../shared/stellar/ledger-time.js";
import {
  persistentLayoutProvenance,
  type LucentPersistentKeySpec,
  persistentKeySemanticId,
} from "../domain/persistent-target.js";
import type {
  PreparedTtlUserRenewal,
  TtlUserPersistentEntry,
  TtlUserRenewalIntent,
} from "../domain/user-renewal.js";
import {
  decodeLucentPersistentLedgerKey,
  lucentPersistentLedgerKey,
} from "./persistent-key-codec.js";

const INTENT_KINDS: Record<TtlUserRenewalIntent["kind"], Set<LucentPersistentKeySpec["kind"]>> = {
  trove: new Set([
    "trove",
    "trove_batch",
    "trove_batch_members",
    "interest_delegate",
    "interest_batch_manager",
    "sorted_node",
    "nft_owner",
    "nft_balance",
  ]),
  stability_deposit: new Set([
    "stability_collateral_sum",
    "stability_yield_sum",
    "stability_deposit",
  ]),
  surplus_claim: new Set(["collateral_surplus_claim"]),
};

export type TtlUserRenewalRpc = Pick<
  rpc.Server,
  "getAccount" | "getLatestLedger" | "getLedgerEntries" | "simulateTransaction"
>;

export type TtlUserRenewalBuilderOptions = {
  inclusionFeeStroops: bigint;
  maximumTransactionFeeStroops: bigint;
  transactionTimeoutSeconds: number;
};

export type ResolvedTtlUserRenewalCall = {
  branch: NormalizedBranch;
  contractId: string;
  functionName: PreparedTtlUserRenewal["functionName"];
  args: xdr.ScVal[];
};

export type TtlUserRenewalTransactionScope = {
  sourceAccount: string;
  networkPassphrase: string;
  sourceSequence: bigint;
  minTime: bigint;
  maxTime: bigint;
  totalFee: bigint;
  contractId: string;
  functionName: PreparedTtlUserRenewal["functionName"];
  args: readonly xdr.ScVal[];
  footprintLedgerKeys: readonly string[];
};

export class TtlUserRenewalPreparationError extends Error {
  constructor(
    message: string,
    readonly classification:
      | "invalid_scope"
      | "not_owner"
      | "missing_position"
      | "unsupported_deployment"
      | "simulation_rejected"
      | "state_restoration_required"
      | "unexpected_footprint"
      | "fee_cap_exceeded",
  ) {
    super(message);
    this.name = "TtlUserRenewalPreparationError";
  }
}

function findBranch(deployment: NormalizedDeployment, branchId: string): NormalizedBranch {
  const branch = deployment.branches.find((candidate) => candidate.id === branchId);
  if (!branch) {
    throw new TtlUserRenewalPreparationError(`unknown Lucent branch ${branchId}`, "invalid_scope");
  }
  return branch;
}

function assertSourceAccount(sourceAccount: string): void {
  try {
    Keypair.fromPublicKey(sourceAccount);
  } catch {
    throw new TtlUserRenewalPreparationError(
      "user TTL source must be an Ed25519 Stellar account",
      "invalid_scope",
    );
  }
}

function assertPositiveU32(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 1 || value > 0xffff_ffff) {
    throw new TtlUserRenewalPreparationError(`${field} must be a positive u32`, "invalid_scope");
  }
}

export function resolveTtlUserRenewalCall(
  deployment: NormalizedDeployment,
  sourceAccount: string,
  intent: TtlUserRenewalIntent,
): ResolvedTtlUserRenewalCall {
  assertSourceAccount(sourceAccount);
  const branch = findBranch(deployment, intent.branchId);
  switch (intent.kind) {
    case "trove":
      assertPositiveU32(intent.troveId, "troveId");
      return {
        branch,
        contractId: branch.contracts.borrowerOperations,
        functionName: "extend_trove_ttl",
        args: [nativeToScVal(intent.troveId, { type: "u32" })],
      };
    case "stability_deposit": {
      if (intent.account !== sourceAccount) {
        throw new TtlUserRenewalPreparationError(
          "user TTL renewal account must equal the wallet fee source",
          "invalid_scope",
        );
      }
      if (
        !persistentLayoutProvenance(branch.sourceCommit, branch.localBuild)
          ?.semanticUserRenewalMethods.extendDepositorTtl
      ) {
        throw new TtlUserRenewalPreparationError(
          "the supported Lucent deployment does not expose StabilityPool::extend_depositor_ttl",
          "unsupported_deployment",
        );
      }
      const account = Address.fromString(intent.account).toScVal();
      return {
        branch,
        contractId: branch.contracts.stabilityPool,
        functionName: "extend_depositor_ttl",
        args: [account],
      };
    }
    case "surplus_claim": {
      if (intent.account !== sourceAccount) {
        throw new TtlUserRenewalPreparationError(
          "user TTL renewal account must equal the wallet fee source",
          "invalid_scope",
        );
      }
      const account = Address.fromString(intent.account).toScVal();
      return {
        branch,
        contractId: branch.contracts.collateralSurplusPool,
        functionName: "extend_claim_ttl",
        args: [account],
      };
    }
  }
}

function canonicalKeys(values: readonly string[]): string[] {
  const unique = new Set(values);
  if (unique.size !== values.length) {
    throw new TtlUserRenewalPreparationError(
      "user TTL footprint contains duplicate ledger keys",
      "unexpected_footprint",
    );
  }
  return [...unique].sort();
}

function invalidTransactionScope(message: string): never {
  throw new TtlUserRenewalPreparationError(message, "invalid_scope");
}

export function assertTtlUserRenewalTransactionScope(
  transaction: Transaction,
  expected: TtlUserRenewalTransactionScope,
): void {
  if (transaction.source !== expected.sourceAccount)
    invalidTransactionScope("user TTL source account changed");
  if (transaction.networkPassphrase !== expected.networkPassphrase) {
    invalidTransactionScope("user TTL network passphrase changed");
  }
  if (BigInt(transaction.sequence) !== expected.sourceSequence) {
    invalidTransactionScope("user TTL source sequence changed");
  }
  if (BigInt(transaction.fee) !== expected.totalFee)
    invalidTransactionScope("user TTL fee changed");
  if (
    !transaction.timeBounds ||
    BigInt(transaction.timeBounds.minTime) !== expected.minTime ||
    BigInt(transaction.timeBounds.maxTime) !== expected.maxTime
  ) {
    invalidTransactionScope("user TTL time bounds changed");
  }
  if (transaction.signatures.length !== 0)
    invalidTransactionScope("user TTL builder must return an unsigned envelope");
  if (transaction.operations.length !== 1)
    invalidTransactionScope("user TTL renewal must contain one operation");
  const operation = transaction.operations[0];
  if (!operation) invalidTransactionScope("user TTL renewal operation is missing");
  if (operation.type !== "invokeHostFunction")
    invalidTransactionScope("user TTL renewal is not a contract call");
  if (operation.source)
    invalidTransactionScope("user TTL renewal operation has an unexpected source");
  if ((operation.auth?.length ?? 0) !== 0) {
    invalidTransactionScope(
      "permissionless user TTL renewal unexpectedly contains authorization entries",
    );
  }
  if (operation.func.switch().name !== "hostFunctionTypeInvokeContract") {
    invalidTransactionScope("user TTL renewal does not invoke a contract function");
  }
  const invocation = operation.func.invokeContract();
  if (Address.fromScAddress(invocation.contractAddress()).toString() !== expected.contractId) {
    invalidTransactionScope("user TTL renewal contract changed");
  }
  if (invocation.functionName().toString() !== expected.functionName) {
    invalidTransactionScope("user TTL renewal function changed");
  }
  const actualArgs = invocation.args();
  if (
    actualArgs.length !== expected.args.length ||
    actualArgs.some((value, index) => {
      const wanted = expected.args[index];
      return !wanted || !value.toXDR().equals(wanted.toXDR());
    })
  ) {
    invalidTransactionScope("user TTL renewal arguments changed");
  }
  const extension = transaction.toEnvelope().v1().tx().ext();
  if (extension.switch() !== 1)
    invalidTransactionScope("user TTL renewal has no Soroban transaction data");
  const transactionData = extension.sorobanData();
  if (
    transactionData.ext().switch() === 1 &&
    transactionData.ext().resourceExt().archivedSorobanEntries().length > 0
  ) {
    invalidTransactionScope("user TTL renewal must not automatically restore archived entries");
  }
  const footprint = transactionData.resources().footprint();
  const actualKeys = canonicalKeys(
    [...footprint.readOnly(), ...footprint.readWrite()].map((key) => key.toXDR("base64")),
  );
  const expectedKeys = canonicalKeys(expected.footprintLedgerKeys);
  if (
    actualKeys.length !== expectedKeys.length ||
    actualKeys.some((value, index) => value !== expectedKeys[index])
  ) {
    invalidTransactionScope("user TTL renewal footprint changed");
  }
}

function isNamedPersistentData(key: xdr.LedgerKey): boolean {
  return (
    key.switch() === xdr.LedgerEntryType.contractData() &&
    key.contractData().durability() === xdr.ContractDataDurability.persistent() &&
    key.contractData().key().switch().name !== "scvLedgerKeyContractInstance"
  );
}

function semanticAnchor(intent: TtlUserRenewalIntent): LucentPersistentKeySpec["kind"] {
  switch (intent.kind) {
    case "trove":
      return "trove";
    case "stability_deposit":
      return "stability_deposit";
    case "surplus_claim":
      return "collateral_surplus_claim";
  }
}

export class StellarTtlUserRenewalBuilder {
  constructor(
    private readonly deployment: NormalizedDeployment,
    private readonly server: TtlUserRenewalRpc,
    private readonly options: TtlUserRenewalBuilderOptions,
  ) {
    if (persistentLayoutProvenance(deployment.sourceCommit, deployment.localBuild) === null) {
      throw new Error("user TTL builder requires the pinned Lucent source commit");
    }
    if (options.inclusionFeeStroops < 100n) {
      throw new Error("user TTL inclusion fee must be at least 100 stroops");
    }
    if (options.maximumTransactionFeeStroops < options.inclusionFeeStroops) {
      throw new Error("user TTL fee cap must cover the inclusion fee");
    }
    if (
      !Number.isInteger(options.transactionTimeoutSeconds) ||
      options.transactionTimeoutSeconds < 1 ||
      options.transactionTimeoutSeconds > 3_600
    ) {
      throw new Error("user TTL transaction timeout must be between 1 and 3600 seconds");
    }
  }

  async prepare(
    sourceAccount: string,
    intent: TtlUserRenewalIntent,
  ): Promise<PreparedTtlUserRenewal> {
    const call = resolveTtlUserRenewalCall(this.deployment, sourceAccount, intent);
    if (intent.kind === "trove")
      await this.#assertTroveOwner(call.branch, intent.troveId, sourceAccount);

    const account = await this.server.getAccount(sourceAccount);
    // Sampled after the prerequisite reads, as late as before the single-observation change: the
    // deadline is this close time plus the timeout, so time spent on slower reads must not shorten it.
    const latestLedger = await this.server.getLatestLedger();
    const maximumTime =
      ledgerCloseTime(latestLedger) + BigInt(this.options.transactionTimeoutSeconds);
    const baseTransaction = new TransactionBuilder(account, {
      fee: this.options.inclusionFeeStroops.toString(),
      networkPassphrase: this.deployment.networkPassphrase,
    })
      .addOperation(new Contract(call.contractId).call(call.functionName, ...call.args))
      .setTimebounds(0, Number(maximumTime))
      .build();
    const simulation = await this.server.simulateTransaction(baseTransaction);
    if (rpc.Api.isSimulationRestore(simulation)) {
      throw new TtlUserRenewalPreparationError(
        "user TTL renewal requires archived-state restoration",
        "state_restoration_required",
      );
    }
    if (rpc.Api.isSimulationError(simulation) || !simulation.result) {
      throw new TtlUserRenewalPreparationError(
        `user TTL renewal simulation rejected${rpc.Api.isSimulationError(simulation) ? `: ${simulation.error}` : ""}`,
        "simulation_rejected",
      );
    }
    if (simulation.result.auth.length !== 0) {
      throw new TtlUserRenewalPreparationError(
        "permissionless user TTL method unexpectedly requested authorization",
        "unexpected_footprint",
      );
    }
    const transaction = rpc.assembleTransaction(baseTransaction, simulation).build();
    const totalFee = BigInt(transaction.fee);
    try {
      assertFeeCap(totalFee, this.options.maximumTransactionFeeStroops);
    } catch (error) {
      if (error instanceof FeeCapExceededError) {
        throw new TtlUserRenewalPreparationError(error.message, "fee_cap_exceeded");
      }
      throw error;
    }

    const footprint = simulation.transactionData.build().resources().footprint();
    const footprintKeys = [...footprint.readOnly(), ...footprint.readWrite()];
    const footprintLedgerKeys = canonicalKeys(footprintKeys.map((key) => key.toXDR("base64")));
    const semanticKeys = new Map<string, LucentPersistentKeySpec>();
    for (const key of footprintKeys) {
      const spec = decodeLucentPersistentLedgerKey(call.branch, key);
      if (spec) {
        if (!INTENT_KINDS[intent.kind].has(spec.kind)) {
          throw new TtlUserRenewalPreparationError(
            `user TTL method touched unexpected persistent key ${spec.kind}`,
            "unexpected_footprint",
          );
        }
        semanticKeys.set(key.toXDR("base64"), spec);
      } else if (isNamedPersistentData(key)) {
        throw new TtlUserRenewalPreparationError(
          "user TTL method touched an unknown persistent key",
          "unexpected_footprint",
        );
      }
    }
    if (![...semanticKeys.values()].some((spec) => spec.kind === semanticAnchor(intent))) {
      throw new TtlUserRenewalPreparationError(
        "user TTL method omitted its required position record",
        "unexpected_footprint",
      );
    }

    const ledgerKeys = footprintKeys.filter((key) => semanticKeys.has(key.toXDR("base64")));
    const entriesResponse = await this.server.getLedgerEntries(...ledgerKeys);
    const entriesByKey = new Map(
      entriesResponse.entries.map((entry) => [entry.key.toXDR("base64"), entry]),
    );
    const observedLedger = BigInt(
      Math.max(simulation.latestLedger, entriesResponse.latestLedger, latestLedger.sequence),
    );
    if (intent.kind === "trove") {
      const ownerLedgerKey = lucentPersistentLedgerKey(call.branch, {
        kind: "nft_owner",
        troveId: intent.troveId,
      }).toXDR("base64");
      const ownerEntry = entriesByKey.get(ownerLedgerKey);
      const owner = ownerEntry
        ? (scValToNative(ownerEntry.val.contractData().val()) as unknown)
        : null;
      if (owner !== sourceAccount) {
        throw new TtlUserRenewalPreparationError(
          "wallet no longer owns this Lucent trove after simulation",
          "not_owner",
        );
      }
    }
    const persistentEntries: TtlUserPersistentEntry[] = [];
    for (const [ledgerKeyXdr, key] of semanticKeys) {
      const entry = entriesByKey.get(ledgerKeyXdr);
      if (!entry || entry.liveUntilLedgerSeq === undefined) continue;
      const liveUntilLedger = BigInt(entry.liveUntilLedgerSeq);
      persistentEntries.push({
        semanticId: persistentKeySemanticId(call.branch.id, key),
        key,
        contractId: Address.fromScAddress(entry.key.contractData().contract()).toString(),
        ledgerKeyXdr,
        liveUntilLedger,
        remainingLedgers: liveUntilLedger > observedLedger ? liveUntilLedger - observedLedger : 0n,
      });
    }
    persistentEntries.sort((left, right) => left.semanticId.localeCompare(right.semanticId));
    const anchor = semanticAnchor(intent);
    if (!persistentEntries.some((entry) => entry.key.kind === anchor)) {
      throw new TtlUserRenewalPreparationError(
        "user TTL position record is missing",
        "missing_position",
      );
    }
    const minimumLiveUntilLedger = persistentEntries.reduce(
      (minimum, entry) => (entry.liveUntilLedger < minimum ? entry.liveUntilLedger : minimum),
      persistentEntries[0]?.liveUntilLedger ?? 0n,
    );
    const minimumRemainingLedgers = persistentEntries.reduce(
      (minimum, entry) => (entry.remainingLedgers < minimum ? entry.remainingLedgers : minimum),
      persistentEntries[0]?.remainingLedgers ?? 0n,
    );

    assertTtlUserRenewalTransactionScope(transaction, {
      sourceAccount,
      networkPassphrase: this.deployment.networkPassphrase,
      sourceSequence: BigInt(baseTransaction.sequence),
      minTime: 0n,
      maxTime: maximumTime,
      totalFee,
      contractId: call.contractId,
      functionName: call.functionName,
      args: call.args,
      footprintLedgerKeys,
    });
    return {
      intent,
      sourceAccount,
      networkPassphrase: this.deployment.networkPassphrase,
      contractId: call.contractId,
      functionName: call.functionName,
      sourceSequence: BigInt(baseTransaction.sequence),
      minTime: 0n,
      maxTime: maximumTime,
      simulationLedger: BigInt(simulation.latestLedger),
      observationLedger: observedLedger,
      inclusionFee: this.options.inclusionFeeStroops,
      resourceFee: BigInt(simulation.minResourceFee),
      totalFee,
      transactionHash: transaction.hash().toString("hex"),
      unsignedEnvelopeXdr: transaction.toXDR(),
      footprintLedgerKeys,
      persistentEntries,
      minimumLiveUntilLedger,
      minimumRemainingLedgers,
    };
  }

  async #assertTroveOwner(
    branch: NormalizedBranch,
    troveId: number,
    sourceAccount: string,
  ): Promise<void> {
    const ownerKey = lucentPersistentLedgerKey(branch, { kind: "nft_owner", troveId });
    const response = await this.server.getLedgerEntries(ownerKey);
    const entry = response.entries.find(
      (candidate) => candidate.key.toXDR("base64") === ownerKey.toXDR("base64"),
    );
    if (!entry || entry.val.switch() !== xdr.LedgerEntryType.contractData()) {
      throw new TtlUserRenewalPreparationError(
        "Lucent trove owner record is missing",
        "missing_position",
      );
    }
    const owner = scValToNative(entry.val.contractData().val()) as unknown;
    if (owner !== sourceAccount) {
      throw new TtlUserRenewalPreparationError(
        "wallet is not the current owner of this Lucent trove",
        "not_owner",
      );
    }
  }
}
