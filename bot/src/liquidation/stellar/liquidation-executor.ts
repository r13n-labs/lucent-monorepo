import { createHash } from "node:crypto";

import {
  Address,
  Contract,
  Keypair,
  Transaction,
  TransactionBuilder,
  authorizeEntry,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import type { Result } from "@stellar/stellar-sdk/contract";

import type { FeePolicy } from "../../shared/domain/transaction-policy.js";
import {
  FeeCapExceededError,
  assertFeeCap,
  chooseInclusionFee,
} from "../../shared/domain/transaction-policy.js";
import { safeJson } from "../../shared/serialization/json.js";
import {
  Client as BranchManagerClient,
  type LiquidationTotals as GeneratedLiquidationTotals,
} from "../../shared/stellar/generated/branch_manager/src/index.js";
import { ledgerCloseTime } from "../../shared/stellar/ledger-time.js";
import {
  normalizeBranchManagerRoles,
  reviewedBranchManagerClient,
} from "../../shared/stellar/reviewed-branch-manager.js";
import { runWithRpcPriority } from "../../shared/stellar/rpc-limiter.js";
import { submitRpcServer } from "../../shared/stellar/rpc-pool.js";
import {
  CONTRACT_KEYS,
  CONTRACT_NAMES,
  branchContractProfile,
} from "../../shared/stellar/supported-contracts.js";
import {
  resolveTransaction,
  decodePersistedTransaction,
  submitTransaction,
} from "../../shared/stellar/transaction-lifecycle.js";
import { assertResolutionRpcReady } from "../../shared/stellar/transaction-resolution.js";
import type { NormalizedBranch, NormalizedDeployment } from "../config/types.js";
import type { LiquidationAttempt } from "../domain/liquidation-attempt.js";
import {
  ContractCompatibilityError,
  type LiquidationExecutor,
  LiquidationPreparationError,
  type LiquidationTotals,
  type PreparedLiquidation,
  type SignedLiquidation,
  type SubmissionResult,
  type TransactionResolution,
} from "../ports/liquidation-executor.js";

type PreparedInternal = {
  baseTransaction: Transaction;
  simulation: rpc.Api.SimulateTransactionSuccessResponse;
};

type ExecutorOptions = {
  /**
   * The process's pool for the pinned submit endpoint. When set, this executor sends through that
   * pool's client, so its requests are counted, gated and reflected in readiness with the rest.
   */
  submitRpcPool?: import("../../shared/stellar/rpc-pool.js").RpcPool;
  resolutionRpcPool?: import("../../shared/stellar/rpc-pool.js").RpcPool;
  resolutionRpcQuorum?: number;
  deployment: NormalizedDeployment;
  sourceKeypair: Keypair | null;
  submitHeaders: Record<string, string>;
  feePolicy: FeePolicy;
  transactionTimeoutSeconds: number;
  authLedgerTtl: number;
  submitRpcTimeoutMs?: number;
};

function contractError(error: string): string {
  const match = error.match(/Error\(Contract,\s*#(\d+)\)/);
  if (!match) return error;
  const names: Record<string, string> = {
    "21": "EmptyLiquidationBatch",
    "22": "LiquidationBatchTooLarge",
    "23": "NothingToLiquidate",
    "24": "CannotRedistribute",
  };
  return `${names[match[1] ?? ""] ?? "contract error"} (#${match[1]})`;
}

function normalizedTotals(value: GeneratedLiquidationTotals): LiquidationTotals {
  return {
    debtOffset: value.debt_offset,
    debtRedistributed: value.debt_redistributed,
    collateralToStabilityPool: value.collateral_to_sp,
    collateralRedistributed: value.collateral_redistributed,
    collateralSurplus: value.collateral_surplus,
    collateralCompensation: value.collateral_compensation,
    trovesLiquidated: value.troves_liquidated,
  };
}

function authorizationMismatch(message: string): never {
  throw new LiquidationPreparationError(message, "authorization_mismatch");
}

export function assertLiquidationAuthorizationScope(
  entries: readonly xdr.SorobanAuthorizationEntry[],
  contractId: string,
  sourceAccount: string,
  expectedArgs: readonly xdr.ScVal[],
): void {
  if (entries.length !== 1) {
    authorizationMismatch("liquidation simulation returned an unexpected authorization count");
  }
  const entry = entries[0];
  if (!entry) authorizationMismatch("liquidation authorization entry is missing");

  const credentials = entry.credentials();
  if (credentials.switch().name === "sorobanCredentialsAddress") {
    const address = Address.fromScAddress(credentials.address().address()).toString();
    if (address !== sourceAccount) {
      authorizationMismatch("liquidation authorization belongs to an unexpected address");
    }
  } else if (credentials.switch().name !== "sorobanCredentialsSourceAccount") {
    authorizationMismatch("liquidation uses an unsupported authorization credential type");
  }

  const invocation = entry.rootInvocation();
  const fn = invocation.function();
  if (fn.switch().name !== "sorobanAuthorizedFunctionTypeContractFn") {
    authorizationMismatch("liquidation authorization is not a contract invocation");
  }
  const contractFn = fn.contractFn();
  if (Address.fromScAddress(contractFn.contractAddress()).toString() !== contractId) {
    authorizationMismatch("liquidation authorization targets an unexpected contract");
  }
  if (contractFn.functionName().toString() !== "batch_liquidate_troves") {
    authorizationMismatch("liquidation authorization targets an unexpected function");
  }
  const actualArgs = contractFn.args();
  if (
    actualArgs.length !== expectedArgs.length ||
    actualArgs.some((value, index) => {
      const expected = expectedArgs[index];
      return !expected || !value.toXDR().equals(expected.toXDR());
    })
  ) {
    authorizationMismatch("liquidation authorization contains unexpected arguments");
  }
  if (invocation.subInvocations().length !== 0) {
    authorizationMismatch("liquidation authorization contains unexpected sub-invocations");
  }
}

export class StellarLiquidationExecutor implements LiquidationExecutor {
  readonly sourceAccount: string | null;
  readonly #server: rpc.Server;

  constructor(private readonly options: ExecutorOptions) {
    this.sourceAccount = options.sourceKeypair?.publicKey() ?? null;
    this.#server = submitRpcServer(options.submitRpcPool, {
      url: options.deployment.submitRpcUrl,
      allowHttp: new URL(options.deployment.submitRpcUrl).protocol === "http:",
      headers: options.submitHeaders,
      timeoutMs: options.submitRpcTimeoutMs ?? 30_000,
    });
  }

  async verifyBranch(branch: NormalizedBranch): Promise<void> {
    const profile = branchContractProfile(branch);
    const checks = CONTRACT_KEYS.map((key) => ({
      name: CONTRACT_NAMES[key],
      contractId: branch.contracts[key],
      hashes: profile.contracts[key].hashes,
    }));
    const actual = await Promise.all(
      checks.map(async (check) => ({
        ...check,
        hash: createHash("sha256")
          .update(await this.#server.getContractWasmByContractId(check.contractId))
          .digest("hex"),
      })),
    );
    for (const check of actual) {
      if (!check.hashes.includes(check.hash)) {
        throw new ContractCompatibilityError(
          `${check.name} deployed Wasm hash is not approved for execution`,
        );
      }
    }
    if (!this.sourceAccount)
      throw new Error("contract role verification requires a source account");
    // The legacy bindings cannot decode the renamed mainnet-v1 roles struct.
    const rolesResult =
      profile.abi === "mainnet-v1"
        ? (
            await (
              await reviewedBranchManagerClient(
                this.#clientOptions(branch, this.sourceAccount),
                profile.contracts.branchManager.hashes[0]!,
              )
            ).roles()
          ).result
        : (await this.#client(branch, this.sourceAccount).roles()).result;
    if (rolesResult.isErr()) {
      throw new ContractCompatibilityError("BranchManager roles could not be verified");
    }
    const roles = normalizeBranchManagerRoles(rolesResult.unwrap());
    const expectedRoles: Record<keyof typeof roles, string> = {
      active_pool: branch.contracts.activePool,
      borrower_operations: branch.contracts.borrowerOperations,
      collateral_registry: branch.contracts.collateralRegistry,
      collateral_surplus_pool: branch.contracts.collateralSurplusPool,
      default_pool: branch.contracts.defaultPool,
      // The legacy ABI names this role price_oracle; mainnet-v1 price_feed is normalized to it.
      price_oracle: branch.contracts.priceFeed,
      sorted_troves: branch.contracts.sortedTroves,
      stability_pool: branch.contracts.stabilityPool,
      star_usd_controller: branch.contracts.starUsdController,
      trove_manager: branch.contracts.troveManager,
      trove_nft: branch.contracts.troveNft,
    };
    for (const [role, expected] of Object.entries(expectedRoles) as Array<
      [keyof typeof roles, string]
    >) {
      if (roles[role] !== expected) {
        throw new ContractCompatibilityError(
          `BranchManager ${role} role does not match the deployment manifest`,
        );
      }
    }
  }

  async getSignerBalance(sourceAccount: string): Promise<bigint> {
    const accountId = Keypair.fromPublicKey(sourceAccount).xdrAccountId();
    const ledgerKey = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
    // The worker reads this balance on every tick, which is monitoring, even though the executor's
    // client defaults to execution priority.
    const entry = await runWithRpcPriority("monitor", () => this.#server.getLedgerEntry(ledgerKey));
    if (entry.val.switch().name !== "account") {
      throw new Error("signer ledger entry is not an account");
    }
    return entry.val.account().balance().toBigInt();
  }

  async prepare(branch: NormalizedBranch, troveIds: number[]): Promise<PreparedLiquidation> {
    if (!this.sourceAccount || !this.options.sourceKeypair) {
      throw new Error("liquidator signer is unavailable");
    }
    if (
      troveIds.length < 1 ||
      troveIds.length > branch.maxLiquidationBatch ||
      troveIds.length > 6 ||
      new Set(troveIds).size !== troveIds.length
    ) {
      throw new Error("liquidation requires one to six unique trove IDs");
    }

    const [account, feeStats] = await Promise.all([
      this.#server.getAccount(this.sourceAccount),
      this.options.feePolicy.percentile ? this.#server.getFeeStats() : Promise.resolve(null),
    ]);
    // Sampled after the prerequisite reads, as late as before the single-observation change: the
    // deadline is this close time plus the timeout, so time spent on slower reads must not shorten it.
    const latestLedger = await this.#server.getLatestLedger();
    const percentile = this.options.feePolicy.percentile;
    const networkFee =
      feeStats && percentile ? BigInt(feeStats.sorobanInclusionFee[percentile]) : null;
    const inclusionFee = chooseInclusionFee(this.options.feePolicy, networkFee);
    const closeTime = ledgerCloseTime(latestLedger);
    const maximumTime = closeTime + BigInt(this.options.transactionTimeoutSeconds);

    const client = this.#client(branch, this.sourceAccount);
    const args = client.spec.funcArgsToScVals("batch_liquidate_troves", {
      liquidator: this.sourceAccount,
      trove_ids: troveIds,
    });
    const baseTransaction = new TransactionBuilder(account, {
      fee: inclusionFee.toString(),
      networkPassphrase: this.options.deployment.networkPassphrase,
    })
      .addOperation(
        new Contract(branch.contracts.branchManager).call("batch_liquidate_troves", ...args),
      )
      .setTimebounds(0, Number(maximumTime))
      .build();

    const simulation = await this.#server.simulateTransaction(baseTransaction);
    if (rpc.Api.isSimulationRestore(simulation)) {
      throw new LiquidationPreparationError(
        "liquidation simulation requires state restoration",
        "state_restoration_required",
      );
    }
    if (rpc.Api.isSimulationError(simulation)) {
      const normalized = contractError(simulation.error);
      throw new LiquidationPreparationError(
        `liquidation simulation rejected: ${normalized}`,
        normalized.startsWith("CannotRedistribute")
          ? "cannot_redistribute"
          : normalized.startsWith("NothingToLiquidate")
            ? "nothing_to_liquidate"
            : "simulation_rejected",
      );
    }
    if (!simulation.result) {
      throw new LiquidationPreparationError(
        "liquidation simulation returned no host-function result",
        "simulation_rejected",
      );
    }
    assertLiquidationAuthorizationScope(
      simulation.result.auth,
      branch.contracts.branchManager,
      this.sourceAccount,
      args,
    );

    const assembled = rpc.assembleTransaction(baseTransaction, simulation).build();
    const resourceFee = BigInt(simulation.minResourceFee);
    const totalFee = BigInt(assembled.fee);
    try {
      assertFeeCap(totalFee, this.options.feePolicy.maximumTransactionFee);
    } catch (error) {
      if (error instanceof FeeCapExceededError) {
        throw new LiquidationPreparationError(error.message, "fee_cap_exceeded");
      }
      throw error;
    }

    return {
      branchId: branch.id,
      troveIds: [...troveIds],
      simulationLedger: BigInt(simulation.latestLedger),
      simulationResultJson: safeJson({
        status: "success",
        authEntries: simulation.result.auth.length,
        latestLedger: simulation.latestLedger,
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

  async sign(prepared: PreparedLiquidation): Promise<SignedLiquidation> {
    if (this.options.resolutionRpcPool)
      await assertResolutionRpcReady(
        this.options.resolutionRpcPool,
        this.options.resolutionRpcQuorum ?? 1,
      );
    const keypair = this.options.sourceKeypair;
    if (!keypair || keypair.publicKey() !== this.sourceAccount) {
      throw new Error("liquidator signer is unavailable");
    }
    const internal = prepared.internal as Partial<PreparedInternal>;
    if (!(internal.baseTransaction instanceof Transaction) || !internal.simulation?.result) {
      throw new Error("prepared liquidation payload is invalid");
    }
    const branch = this.options.deployment.branches.find(
      (candidate) => candidate.id === prepared.branchId,
    );
    if (!branch) throw new Error(`unknown prepared liquidation branch ${prepared.branchId}`);
    const expectedArgs = this.#client(branch, this.sourceAccount).spec.funcArgsToScVals(
      "batch_liquidate_troves",
      { liquidator: this.sourceAccount, trove_ids: prepared.troveIds },
    );
    assertLiquidationAuthorizationScope(
      internal.simulation.result.auth,
      branch.contracts.branchManager,
      this.sourceAccount,
      expectedArgs,
    );
    const ledgerWindow = Math.ceil(this.options.transactionTimeoutSeconds / 5) + 2;
    const validUntil =
      internal.simulation.latestLedger + Math.min(this.options.authLedgerTtl, ledgerWindow);
    const auth = await Promise.all(
      internal.simulation.result.auth.map(async (entry) => {
        const credentials = entry.credentials();
        if (credentials.switch().name === "sorobanCredentialsSourceAccount") return entry;
        if (credentials.switch().name !== "sorobanCredentialsAddress") {
          throw new LiquidationPreparationError(
            "unsupported Soroban authorization credential type",
            "authorization_mismatch",
          );
        }
        const address = Address.fromScAddress(credentials.address().address()).toString();
        if (address !== keypair.publicKey()) {
          throw new LiquidationPreparationError(
            `liquidation requires an unexpected authorization address ${address}`,
            "authorization_mismatch",
          );
        }
        return authorizeEntry(
          entry,
          keypair,
          validUntil,
          this.options.deployment.networkPassphrase,
        );
      }),
    );
    const signedSimulation: rpc.Api.SimulateTransactionSuccessResponse = {
      ...internal.simulation,
      result: { ...internal.simulation.result, auth },
    };
    const transaction = rpc.assembleTransaction(internal.baseTransaction, signedSimulation).build();
    assertFeeCap(BigInt(transaction.fee), this.options.feePolicy.maximumTransactionFee);
    transaction.sign(keypair);
    return {
      envelopeXdr: transaction.toXDR(),
      transactionHash: transaction.hash().toString("hex"),
    };
  }

  async submit(signedEnvelopeXdr: string, expectedHash: string): Promise<SubmissionResult> {
    const transaction = decodePersistedTransaction(
      signedEnvelopeXdr,
      this.options.deployment.networkPassphrase,
      expectedHash,
      (message) => new Error(message),
    );
    return submitTransaction(this.#server, transaction);
  }

  async resolveOnce(attempt: LiquidationAttempt): Promise<TransactionResolution> {
    return resolveTransaction<TransactionResolution>(attempt, {
      server: this.#server,
      ...(this.options.resolutionRpcPool ? { pool: this.options.resolutionRpcPool } : {}),
      quorum: this.options.resolutionRpcQuorum ?? 1,
      missingExpiration: "pending",
      confirmed: (transaction) => ({
        status: "confirmed",
        ledger: BigInt(transaction.ledger),

        totals: transaction.returnValue
          ? this.#decodeTotals(attempt.branchId, attempt.sourceAccount, transaction.returnValue)
          : null,
      }),
      failed: (transaction) => ({
        status: "failed",
        ledger: BigInt(transaction.ledger),

        error: `transaction failed on chain (${transaction.resultXdr.result().switch().name})`,
      }),
    });
  }

  #clientOptions(branch: NormalizedBranch, sourceAccount: string) {
    return {
      contractId: branch.contracts.branchManager,
      networkPassphrase: this.options.deployment.networkPassphrase,
      rpcUrl: this.options.deployment.submitRpcUrl,
      publicKey: sourceAccount,
      allowHttp: new URL(this.options.deployment.submitRpcUrl).protocol === "http:",
      headers: this.options.submitHeaders,
      server: this.#server,
    };
  }

  #client(branch: NormalizedBranch, sourceAccount: string): BranchManagerClient {
    return new BranchManagerClient(this.#clientOptions(branch, sourceAccount));
  }

  #decodeTotals(
    branchId: string,
    sourceAccount: string,
    value: xdr.ScVal,
  ): LiquidationTotals | null {
    const branch = this.options.deployment.branches.find((candidate) => candidate.id === branchId);
    if (!branch) return null;
    try {
      const decoded = this.#client(branch, sourceAccount).spec.funcResToNative(
        "batch_liquidate_troves",
        value,
      ) as Result<GeneratedLiquidationTotals>;
      if (decoded.isErr()) return null;
      return normalizedTotals(decoded.unwrap());
    } catch {
      return null;
    }
  }
}
