import { createHash } from "node:crypto";

import {
  Address,
  Contract,
  Keypair,
  Transaction,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type { Result } from "@stellar/stellar-sdk/contract";

import type { NormalizedDeployment } from "../../shared/config/deployment-types.js";
import { I128_MAX, assertNonNegativeI128 } from "../../shared/domain/precision.js";
import type { FeePolicy } from "../../shared/domain/transaction-policy.js";
import {
  FeeCapExceededError,
  assertFeeCap,
  chooseInclusionFee,
} from "../../shared/domain/transaction-policy.js";
import { safeJson } from "../../shared/serialization/json.js";
import {
  Client as BranchManagerClient,
  type Roles as BranchManagerRoles,
} from "../../shared/stellar/generated/branch_manager/src/index.js";
import {
  Client as CollateralRegistryClient,
  type RegistryRedemptionResult,
} from "../../shared/stellar/generated/collateral_registry/src/index.js";
import { ledgerCloseTime } from "../../shared/stellar/ledger-time.js";
import {
  normalizeBranchManagerRoles,
  reviewedBranchManagerClient,
} from "../../shared/stellar/reviewed-branch-manager.js";
import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import { submitRpcServer } from "../../shared/stellar/rpc-pool.js";
import { contractProfile } from "../../shared/stellar/supported-contracts.js";
import { classifyAbsentTransaction } from "../../shared/stellar/transaction-lifecycle.js";
import {
  resolveTransaction,
  submitTransaction,
  decodePersistedTransaction,
} from "../../shared/stellar/transaction-lifecycle.js";
import { assertResolutionRpcReady } from "../../shared/stellar/transaction-resolution.js";
import { checkRedemptionResources, redemptionIterations } from "../domain/batching.js";
import { RATE_SCALE } from "../domain/routing.js";
import type { Ed25519Signer } from "../ports/ed25519-signer.js";
import type {
  PreparedRedemption,
  RedemptionExecutor,
  RedemptionResolution,
  RedemptionResolutionInput,
  RedemptionResult,
  RedemptionSubmission,
  SignedRedemption,
} from "../ports/redemption-executor.js";
import {
  RedemptionCompatibilityError,
  RedemptionEnvelopeIntegrityError,
  RedemptionPreparationError,
} from "../ports/redemption-executor.js";
import type { RedemptionSnapshot } from "../ports/redemption-reader.js";
import {
  authorizeSorobanEntryVerified,
  signDigestVerified,
  transactionSigningIntent,
} from "./ed25519-signer.js";
import { redemptionCompatibility } from "./supported-deployments.js";

type PreparedInternal = {
  baseTransaction: Transaction;
  simulation: rpc.Api.SimulateTransactionSuccessResponse;
};

export type RedemptionExecutorOptions = {
  deployment: NormalizedDeployment;
  signer: Ed25519Signer | null;
  sourcePublicKey?: string;
  submitHeaders: Record<string, string>;
  feePolicy: FeePolicy;
  transactionTimeoutSeconds: number;
  authLedgerTtl: number;
  submitRpcTimeoutMs?: number;
  /** The process's pool for the pinned submit endpoint; see `submitRpcServer`. */
  submitRpcPool?: RpcPool;
  resolutionRpcPool?: RpcPool;
  resolutionRpcQuorum?: number;
};

function contractError(error: string): string {
  const match = error.match(/Error\(Contract,\s*#(\d+)\)/);
  if (!match) return error;
  const names: Record<string, string> = {
    "31": "InvalidRedemptionAmount",
    "32": "InvalidMaximumFee",
    "33": "NoRedeemableDebt",
    "34": "InvalidStarUSDController",
    "35": "RedemptionIterationsTooHigh",
  };
  return `${names[match[1] ?? ""] ?? "contract error"} (#${match[1]})`;
}

function normalizeResult(value: RegistryRedemptionResult): RedemptionResult {
  return {
    requestedDebt: value.requested_debt,
    allocatedDebt: value.allocated_debt,
    redeemedDebt: value.redeemed_debt,
    collateralSent: value.collateral_sent,
    collateralFee: value.collateral_fee,
    branchesUsed: value.branches_used,
  };
}

function authorizationMismatch(message: string): never {
  throw new RedemptionPreparationError(message, "authorization_mismatch");
}

export function assertRedemptionBranchRoles(
  branch: NormalizedDeployment["branches"][number],
  roles: BranchManagerRoles,
): void {
  const expectedRoles: Record<keyof BranchManagerRoles, string> = {
    active_pool: branch.contracts.activePool,
    borrower_operations: branch.contracts.borrowerOperations,
    collateral_registry: branch.contracts.collateralRegistry,
    collateral_surplus_pool: branch.contracts.collateralSurplusPool,
    default_pool: branch.contracts.defaultPool,
    // Legacy wire field name; the mainnet-v1 price_feed role is normalized to it.
    price_oracle: branch.contracts.priceFeed,
    sorted_troves: branch.contracts.sortedTroves,
    stability_pool: branch.contracts.stabilityPool,
    star_usd_controller: branch.contracts.starUsdController,
    trove_manager: branch.contracts.troveManager,
    trove_nft: branch.contracts.troveNft,
  };
  for (const [role, expected] of Object.entries(expectedRoles) as Array<
    [keyof BranchManagerRoles, string]
  >) {
    if (roles[role] !== expected) {
      throw new RedemptionCompatibilityError(
        `BranchManager ${role} role does not match the deployment manifest`,
      );
    }
  }
}

export const classifyAbsentRedemption = classifyAbsentTransaction;

function contractInvocation(invocation: xdr.SorobanAuthorizedInvocation) {
  const fn = invocation.function();
  if (fn.switch().name !== "sorobanAuthorizedFunctionTypeContractFn") {
    authorizationMismatch("redemption authorization is not a contract invocation");
  }
  return fn.contractFn();
}

export function assertRedemptionAuthorizationScope(
  entries: readonly xdr.SorobanAuthorizationEntry[],
  registryId: string,
  starUsdSac: string,
  sourceAccount: string,
  expectedRootArgs: readonly xdr.ScVal[],
  expectedAmount: bigint,
): void {
  if (entries.length !== 1) {
    authorizationMismatch("redemption simulation returned an unexpected authorization count");
  }
  const entry = entries[0];
  if (!entry) authorizationMismatch("redemption authorization entry is missing");
  const credentials = entry.credentials();
  if (credentials.switch().name === "sorobanCredentialsAddress") {
    const address = Address.fromScAddress(credentials.address().address()).toString();
    if (address !== sourceAccount) {
      authorizationMismatch("redemption authorization belongs to an unexpected address");
    }
  } else if (credentials.switch().name !== "sorobanCredentialsSourceAccount") {
    authorizationMismatch("redemption uses an unsupported authorization credential type");
  }

  const root = entry.rootInvocation();
  const rootFn = contractInvocation(root);
  if (Address.fromScAddress(rootFn.contractAddress()).toString() !== registryId) {
    authorizationMismatch("redemption authorization targets an unexpected contract");
  }
  if (rootFn.functionName().toString() !== "redeem_collateral") {
    authorizationMismatch("redemption authorization targets an unexpected function");
  }
  const actualRootArgs = rootFn.args();
  if (
    actualRootArgs.length !== expectedRootArgs.length ||
    actualRootArgs.some((value, index) => {
      const expected = expectedRootArgs[index];
      return !expected || !value.toXDR().equals(expected.toXDR());
    })
  ) {
    authorizationMismatch("redemption authorization contains unexpected root arguments");
  }

  const children = root.subInvocations();
  if (children.length !== 1) {
    authorizationMismatch("redemption authorization has an unexpected sub-invocation count");
  }
  const transfer = children[0];
  if (!transfer) authorizationMismatch("redemption starUSD transfer authorization is missing");
  const transferFn = contractInvocation(transfer);
  if (Address.fromScAddress(transferFn.contractAddress()).toString() !== starUsdSac) {
    authorizationMismatch("redemption authorization transfers an unexpected asset");
  }
  if (transferFn.functionName().toString() !== "transfer") {
    authorizationMismatch("redemption authorization contains an unexpected token function");
  }
  const transferArgs = transferFn.args().map((value) => scValToNative(value) as unknown);
  if (
    transferArgs.length !== 3 ||
    transferArgs[0] !== sourceAccount ||
    transferArgs[1] !== registryId ||
    transferArgs[2] !== expectedAmount
  ) {
    authorizationMismatch("redemption starUSD transfer contains unexpected arguments");
  }
  if (transfer.subInvocations().length !== 0) {
    authorizationMismatch("redemption token transfer contains unexpected sub-invocations");
  }
}

export class StellarRedemptionExecutor implements RedemptionExecutor {
  readonly sourceAccount: string | null;
  readonly #server: rpc.Server;

  constructor(private readonly options: RedemptionExecutorOptions) {
    if (
      options.signer &&
      options.sourcePublicKey &&
      options.signer.publicKey !== options.sourcePublicKey
    ) {
      throw new Error("redemption source public key does not match its signer");
    }
    this.sourceAccount = options.signer?.publicKey ?? options.sourcePublicKey ?? null;
    this.#server = submitRpcServer(options.submitRpcPool, {
      url: options.deployment.submitRpcUrl,
      allowHttp: new URL(options.deployment.submitRpcUrl).protocol === "http:",
      headers: options.submitHeaders,
      timeoutMs: options.submitRpcTimeoutMs ?? 30_000,
    });
  }

  async verifyDeployment(snapshot: RedemptionSnapshot): Promise<void> {
    const supportedContracts = redemptionCompatibility(
      this.options.deployment.sourceCommit,
    ).contracts;
    if (snapshot.blockedReasons.length > 0) {
      throw new RedemptionCompatibilityError(
        `redemption snapshot is blocked: ${snapshot.blockedReasons.join("; ")}`,
      );
    }
    const checks = new Map<string, { name: string; hashes: readonly string[] }>();
    const add = (name: string, contractId: string, hashes: readonly string[]) => {
      checks.set(contractId, { name, hashes });
    };
    add(
      "CollateralRegistry",
      this.options.deployment.collateralRegistry,
      supportedContracts.collateralRegistry.hashes,
    );
    for (const branch of this.options.deployment.branches) {
      add("BranchManager", branch.contracts.branchManager, supportedContracts.branchManager.hashes);
      add("TroveManager", branch.contracts.troveManager, supportedContracts.troveManager.hashes);
      add("SortedTroves", branch.contracts.sortedTroves, supportedContracts.sortedTroves.hashes);
      add("priceFeed", branch.contracts.priceFeed, supportedContracts.priceFeed.hashes);
      add("ActivePool", branch.contracts.activePool, supportedContracts.activePool.hashes);
      add("DefaultPool", branch.contracts.defaultPool, supportedContracts.defaultPool.hashes);
      add(
        "CollateralSurplusPool",
        branch.contracts.collateralSurplusPool,
        supportedContracts.collateralSurplusPool.hashes,
      );
      add("StabilityPool", branch.contracts.stabilityPool, supportedContracts.stabilityPool.hashes);
      add(
        "BorrowerOperations",
        branch.contracts.borrowerOperations,
        supportedContracts.borrowerOperations.hashes,
      );
      add(
        "StarUsdController",
        branch.contracts.starUsdController,
        supportedContracts.starUsdController.hashes,
      );
      add("TroveNft", branch.contracts.troveNft, supportedContracts.troveNft.hashes);
    }
    const actual = await Promise.all(
      [...checks.entries()].map(async ([contractId, check]) => ({
        ...check,
        hash: createHash("sha256")
          .update(await this.#server.getContractWasmByContractId(contractId))
          .digest("hex"),
      })),
    );
    for (const check of actual) {
      if (!check.hashes.includes(check.hash)) {
        throw new RedemptionCompatibilityError(
          `${check.name} deployed Wasm hash is not approved for redemption execution`,
        );
      }
    }
    if (!this.sourceAccount) {
      throw new Error("contract role verification requires a source account");
    }
    const mainnetAbi = contractProfile(this.options.deployment.sourceCommit).abi === "mainnet-v1";
    for (const branch of this.options.deployment.branches) {
      const clientOptions = {
        contractId: branch.contracts.branchManager,
        networkPassphrase: this.options.deployment.networkPassphrase,
        rpcUrl: this.options.deployment.submitRpcUrl,
        publicKey: this.sourceAccount,
        allowHttp: new URL(this.options.deployment.submitRpcUrl).protocol === "http:",
        headers: this.options.submitHeaders,
        server: this.#server,
      };
      // The legacy bindings cannot decode the renamed mainnet-v1 roles struct.
      const rolesResult = mainnetAbi
        ? (
            await (
              await reviewedBranchManagerClient(
                clientOptions,
                supportedContracts.branchManager.hashes[0]!,
              )
            ).roles()
          ).result
        : (await new BranchManagerClient(clientOptions).roles()).result;
      if (rolesResult.isErr()) {
        throw new RedemptionCompatibilityError("BranchManager roles could not be verified");
      }
      assertRedemptionBranchRoles(branch, normalizeBranchManagerRoles(rolesResult.unwrap()));
    }
  }

  async getSignerBalance(): Promise<bigint> {
    if (!this.sourceAccount) throw new Error("redemption signer is unavailable");
    const accountId = Keypair.fromPublicKey(this.sourceAccount).xdrAccountId();
    const ledgerKey = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
    const entry = await this.#server.getLedgerEntry(ledgerKey);
    if (entry.val.switch().name !== "account") throw new Error("signer is not a Stellar account");
    const balance = entry.val.account().balance().toBigInt();
    assertNonNegativeI128(balance, "redemption signer balance");
    return balance;
  }

  async getStarUsdBalance(): Promise<bigint> {
    if (!this.sourceAccount) throw new Error("redemption signer is unavailable");
    const account = await this.#server.getAccount(this.sourceAccount);
    const transaction = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: this.options.deployment.networkPassphrase,
    })
      .addOperation(
        new Contract(this.options.deployment.starUsd.sac).call(
          "balance",
          Address.fromString(this.sourceAccount).toScVal(),
        ),
      )
      .setTimeout(0)
      .build();
    const simulation = await this.#server.simulateTransaction(transaction);
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
      const reason = rpc.Api.isSimulationError(simulation) ? simulation.error : "missing result";
      throw new Error(`starUSD balance simulation failed: ${reason}`);
    }
    const value = scValToNative(simulation.result.retval) as unknown;
    if (typeof value !== "bigint") throw new Error("starUSD balance returned a non-i128 value");
    assertNonNegativeI128(value, "starUSD balance");
    return value;
  }

  async prepare(
    amount: bigint,
    maximumFee: bigint,
    maxIterations = 1,
  ): Promise<PreparedRedemption> {
    redemptionIterations.parse(maxIterations);
    if (!this.sourceAccount || !this.options.signer) {
      throw new Error("redemption signer is unavailable");
    }
    assertNonNegativeI128(amount, "amount");
    if (amount === 0n) throw new RangeError("redemption amount must be positive");
    if (maximumFee < 0n || maximumFee > RATE_SCALE || maximumFee > I128_MAX) {
      throw new RangeError("maximum redemption fee must be between zero and RATE_SCALE");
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
    const maximumTime =
      ledgerCloseTime(latestLedger) + BigInt(this.options.transactionTimeoutSeconds);
    const client = this.#client(this.sourceAccount);
    const args = client.spec.funcArgsToScVals("redeem_collateral", {
      redeemer: this.sourceAccount,
      amount,
      maximum_fee: maximumFee,
      max_iterations: maxIterations,
    });
    const baseTransaction = new TransactionBuilder(account, {
      fee: inclusionFee.toString(),
      networkPassphrase: this.options.deployment.networkPassphrase,
    })
      .addOperation(
        new Contract(this.options.deployment.collateralRegistry).call("redeem_collateral", ...args),
      )
      .setTimebounds(0, Number(maximumTime))
      .build();
    const simulation = await this.#server.simulateTransaction(baseTransaction, {
      cpuInstructions: 2_000_000,
    });
    if (rpc.Api.isSimulationRestore(simulation)) {
      throw new RedemptionPreparationError(
        "redemption simulation requires state restoration",
        "state_restoration_required",
      );
    }
    if (rpc.Api.isSimulationError(simulation)) {
      checkRedemptionResources(simulation.error);
      throw new RedemptionPreparationError(
        `redemption simulation rejected: ${contractError(simulation.error)}`,
        "simulation_rejected",
      );
    }
    if (!simulation.result) {
      throw new RedemptionPreparationError(
        "redemption simulation returned no host-function result",
        "simulation_rejected",
      );
    }
    assertRedemptionAuthorizationScope(
      simulation.result.auth,
      this.options.deployment.collateralRegistry,
      this.options.deployment.starUsd.sac,
      this.sourceAccount,
      args,
      amount,
    );
    const projectedResult = this.#decodeResult(this.sourceAccount, simulation.result.retval);
    if (!projectedResult) {
      throw new RedemptionPreparationError(
        "redemption simulation returned an undecodable result",
        "simulation_rejected",
      );
    }

    const assembled = rpc.assembleTransaction(baseTransaction, simulation).build();
    const resourceFee = BigInt(simulation.minResourceFee);
    const totalFee = BigInt(assembled.fee);
    try {
      assertFeeCap(totalFee, this.options.feePolicy.maximumTransactionFee);
    } catch (error) {
      if (error instanceof FeeCapExceededError) {
        throw new RedemptionPreparationError(error.message, "fee_cap_exceeded");
      }
      throw error;
    }
    return {
      amount,
      maximumFee,
      maxIterations,
      simulationLedger: BigInt(simulation.latestLedger),
      simulationResultJson: safeJson({
        status: "success",
        result: projectedResult,
        authEntries: simulation.result.auth.length,
        latestLedger: simulation.latestLedger,
        stateChanges: simulation.stateChanges?.length ?? 0,
      }),
      projectedResult,
      sourceSequence: BigInt(baseTransaction.sequence),
      minTime: 0n,
      maxTime: maximumTime,
      inclusionFee,
      resourceFee,
      totalFee,
      internal: { baseTransaction, simulation } satisfies PreparedInternal,
    };
  }

  async sign(prepared: PreparedRedemption): Promise<SignedRedemption> {
    const signer = this.options.signer;
    if (!signer || signer.publicKey !== this.sourceAccount) {
      throw new Error("redemption signer is unavailable");
    }
    const internal = prepared.internal as Partial<PreparedInternal>;
    if (!(internal.baseTransaction instanceof Transaction) || !internal.simulation?.result) {
      throw new Error("prepared redemption payload is invalid");
    }
    const args = this.#client(signer.publicKey).spec.funcArgsToScVals("redeem_collateral", {
      redeemer: signer.publicKey,
      amount: prepared.amount,
      maximum_fee: prepared.maximumFee,
      max_iterations: prepared.maxIterations,
    });
    assertRedemptionAuthorizationScope(
      internal.simulation.result.auth,
      this.options.deployment.collateralRegistry,
      this.options.deployment.starUsd.sac,
      signer.publicKey,
      args,
      prepared.amount,
    );
    const ledgerWindow = Math.ceil(this.options.transactionTimeoutSeconds / 5) + 2;
    const validUntil =
      internal.simulation.latestLedger + Math.min(this.options.authLedgerTtl, ledgerWindow);
    if (this.options.resolutionRpcPool) {
      await assertResolutionRpcReady(
        this.options.resolutionRpcPool,
        this.options.resolutionRpcQuorum ?? 1,
      );
    }
    await signer.assertReady();
    const auth = await Promise.all(
      internal.simulation.result.auth.map(async (entry) => {
        const credentials = entry.credentials();
        if (credentials.switch().name === "sorobanCredentialsSourceAccount") return entry;
        if (credentials.switch().name !== "sorobanCredentialsAddress") {
          authorizationMismatch("redemption has an unsupported authorization credential type");
        }
        const address = Address.fromScAddress(credentials.address().address()).toString();
        if (address !== signer.publicKey) {
          authorizationMismatch(
            `redemption requires an unexpected authorization address ${address}`,
          );
        }
        return authorizeSorobanEntryVerified(
          signer,
          entry,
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
    const signingIntent = transactionSigningIntent(transaction, "lucent-redemption", {
      sourceAccount: signer.publicKey,
      sourceSequence: prepared.sourceSequence.toString(),
      feeStroops: prepared.totalFee.toString(),
      minTime: prepared.minTime.toString(),
      maxTime: prepared.maxTime.toString(),
    });
    const transactionHash = Buffer.from(signingIntent.transactionHash, "hex");
    const signature = await signDigestVerified(signer, transactionHash, signingIntent);
    transaction.addSignature(signer.publicKey, signature.toString("base64"));
    return {
      envelopeXdr: transaction.toXDR(),
      transactionHash: transactionHash.toString("hex"),
    };
  }

  async submit(
    envelopeXdr: string,
    expectedTransactionHash: string,
  ): Promise<RedemptionSubmission> {
    const transaction = decodePersistedTransaction(
      envelopeXdr,
      this.options.deployment.networkPassphrase,
      expectedTransactionHash,
      (message) => new RedemptionEnvelopeIntegrityError(message),
    );
    return submitTransaction(this.#server, transaction);
  }

  async resolveOnce(attempt: RedemptionResolutionInput): Promise<RedemptionResolution> {
    return resolveTransaction<RedemptionResolution>(attempt, {
      server: this.#server,
      ...(this.options.resolutionRpcPool ? { pool: this.options.resolutionRpcPool } : {}),
      quorum: this.options.resolutionRpcQuorum ?? 1,

      confirmed: (transaction) => ({
        status: "confirmed",
        ledger: BigInt(transaction.ledger),
        actualFeeStroops: transaction.resultXdr.feeCharged().toBigInt(),
        result: transaction.returnValue
          ? this.#decodeResult(this.sourceAccount ?? "", transaction.returnValue)
          : null,
      }),
      failed: (transaction) => ({
        status: "failed",
        ledger: BigInt(transaction.ledger),
        actualFeeStroops: transaction.resultXdr.feeCharged().toBigInt(),
        error: `transaction failed on chain (${transaction.resultXdr.result().switch().name})`,
      }),
    });
  }

  #client(sourceAccount: string): CollateralRegistryClient {
    return new CollateralRegistryClient({
      contractId: this.options.deployment.collateralRegistry,
      networkPassphrase: this.options.deployment.networkPassphrase,
      rpcUrl: this.options.deployment.submitRpcUrl,
      publicKey: sourceAccount,
      allowHttp: new URL(this.options.deployment.submitRpcUrl).protocol === "http:",
      headers: this.options.submitHeaders,
      server: this.#server,
    });
  }

  #decodeResult(sourceAccount: string, value: xdr.ScVal): RedemptionResult | null {
    if (!sourceAccount) return null;
    try {
      const decoded = this.#client(sourceAccount).spec.funcResToNative(
        "redeem_collateral",
        value,
      ) as Result<RegistryRedemptionResult>;
      return decoded.isErr() ? null : normalizeResult(decoded.unwrap());
    } catch {
      return null;
    }
  }
}
