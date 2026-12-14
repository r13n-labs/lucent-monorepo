import {
  Account,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";
import type { Result } from "@stellar/stellar-sdk/contract";

import type { LatestTrove, TroveStatus } from "../../shared/domain/trove.js";
import { Client as SortedTrovesClient } from "../../shared/stellar/generated/sorted_troves/src/index.js";
import {
  type LatestTrove as GeneratedLatestTrove,
  Client as TroveManagerClient,
} from "../../shared/stellar/generated/trove_manager/src/index.js";
import { Client as ProductionPriceFeedClient } from "../../shared/stellar/generated/xlm_usd_price_feed/src/index.js";
import { latestLedgerSequence } from "../../shared/stellar/ledger-sequence.js";
import {
  decodeLiquidationView,
  liquidationViewArguments,
} from "../../shared/stellar/lens/lens-codec.js";
import { LensGuard, assertLensWasmHash } from "../../shared/stellar/lens/lens-guard.js";
import type { LensRuntime } from "../../shared/stellar/lens/lens-runtime.js";
import { requireLensResult, simulateLensView } from "../../shared/stellar/lens/lens-simulation.js";
import { reviewedBranchManagerClient } from "../../shared/stellar/reviewed-branch-manager.js";
import type { RpcEndpoint } from "../../shared/stellar/rpc-pool.js";
import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import { branchContractProfile } from "../../shared/stellar/supported-contracts.js";
import type { NormalizedBranch, NormalizedDeployment } from "../config/types.js";
import type { BranchPolicy, LucentReader, SortedTroveIds } from "../ports/lucent-reader.js";
import { policiesAgree, policyFromLensView } from "./lens-policy.js";
import { mainnetPriceFailure } from "./price-failure.js";

function unwrap<T>(value: Result<T>): T {
  if (value.isErr()) {
    const contractError = value.unwrapErr();
    throw new Error(`Lucent contract error: ${contractError.message || "unknown"}`);
  }
  return value.unwrap();
}

export { mainnetPriceFailure };

export async function readContractI128(
  endpoint: RpcEndpoint,
  viewerPublicKey: string,
  networkPassphrase: string,
  contractId: string,
  method: string,
): Promise<bigint> {
  // Simulation does not check the source account's sequence number, so a read-only call needs no
  // getAccount round trip: the viewer at sequence 0 is the same source the monitoring service uses.
  const transaction = new TransactionBuilder(new Account(viewerPublicKey, "0"), {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(method))
    .setTimeout(0)
    .build();
  const simulation = await endpoint.server.simulateTransaction(transaction);
  if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
    const reason = rpc.Api.isSimulationError(simulation) ? simulation.error : "missing result";
    throw new Error(`${method} simulation failed: ${reason}`);
  }
  const value = scValToNative(simulation.result.retval) as unknown;
  if (typeof value !== "bigint") throw new Error(`${method} returned a non-i128 value`);
  return value;
}

function statusName(value: GeneratedLatestTrove["trove"]["status"]): TroveStatus {
  switch (value.tag) {
    case "NonExistent":
    case "Active":
    case "Zombie":
    case "ClosedByOwner":
    case "ClosedByLiquidation":
      return value.tag;
  }
}

function assertU32(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError(`${field} must be a u32`);
  }
}

export class StellarLucentReader implements LucentReader {
  /** One guard per branch: each cross-checks and falls back on its own evidence. */
  readonly #guards = new Map<string, LensGuard>();

  constructor(
    private readonly deployment: NormalizedDeployment,
    private readonly viewerPublicKey: string,
    private readonly rpcPool: RpcPool,
    private readonly headers: Record<string, string>,
    private readonly lens: LensRuntime | null = null,
  ) {}

  async readMonitoringPolicy(branch: NormalizedBranch): Promise<BranchPolicy> {
    // No lens configured: the monitoring read is the individual read, request for request.
    if (!this.lens) return this.readBranchPolicy(branch);
    return this.#readMonitoringPolicy(branch, this.lens);
  }

  monitoringNotes(): string[] {
    return [...this.#guards.entries()]
      .map(([branchId, guard]) => {
        const note = guard.note();
        return note === null ? null : `${branchId}: ${note}`;
      })
      .filter((note): note is string => note !== null);
  }

  #guard(branchId: string, lens: LensRuntime): LensGuard {
    let guard = this.#guards.get(branchId);
    if (!guard) {
      guard = new LensGuard(
        lens.config,
        lens.observer,
        (reason, detail) => lens.onFallback?.(branchId, reason, detail),
        () => lens.onRecovered?.(branchId),
        lens.clock,
      );
      this.#guards.set(branchId, guard);
    }
    return guard;
  }

  async #readMonitoringPolicy(branch: NormalizedBranch, lens: LensRuntime): Promise<BranchPolicy> {
    return this.#guard(branch.id, lens).read({
      // The individual reads are the source of truth and what every cross-check returns.
      direct: () => this.readBranchPolicy(branch),
      lens: () => this.#readPolicyThroughLens(branch, lens),
      equal: policiesAgree,
      verifyHash: () => this.#verifyLensHash(lens),
    });
  }

  async #verifyLensHash(lens: LensRuntime): Promise<void> {
    // The comparison runs outside the pool so a different hash is the lens's fault, not the endpoint's.
    const wasm = await this.rpcPool.withEndpoint("verify lens Wasm", (endpoint) =>
      endpoint.server.getContractWasmByContractId(lens.config.contractId),
    );
    assertLensWasmHash(wasm, lens.config.wasmHash);
  }

  async #readPolicyThroughLens(branch: NormalizedBranch, lens: LensRuntime): Promise<BranchPolicy> {
    const simulation = await this.rpcPool.withEndpoint(
      "read branch policy through lens",
      (endpoint) =>
        simulateLensView(
          endpoint,
          this.viewerPublicKey,
          this.deployment.networkPassphrase,
          lens.config.contractId,
          "liquidation_view",
          liquidationViewArguments({
            branchManager: branch.contracts.branchManager,
            troveManager: branch.contracts.troveManager,
            sortedTroves: branch.contracts.sortedTroves,
            priceFeed: branch.contracts.priceFeed,
            stabilityPool: branch.contracts.stabilityPool,
          }),
        ),
    );
    const { retval, latestLedger } = requireLensResult(simulation);
    return policyFromLensView(decodeLiquidationView(retval), BigInt(latestLedger));
  }

  #options(endpoint: RpcEndpoint, contractId: string) {
    return {
      contractId,
      networkPassphrase: this.deployment.networkPassphrase,
      rpcUrl: endpoint.url,
      // No publicKey: the SDK then simulates from its null account and skips the getAccount
      // (a getLedgerEntries) round trip it would otherwise make before every read-only call.
      allowHttp: new URL(endpoint.url).protocol === "http:",
      headers: this.headers,
      server: endpoint.server,
    };
  }

  async readBranchPolicy(branch: NormalizedBranch): Promise<BranchPolicy> {
    return this.rpcPool.withEndpoint("read branch policy", async (endpoint) => {
      const profile = branchContractProfile(branch);
      // Both supported deployments expose fetch_price; decode from the reviewed Wasm spec.
      const branchManager = await reviewedBranchManagerClient(
        this.#options(endpoint, branch.contracts.branchManager),
        profile.contracts.branchManager.hashes[0]!,
      );
      const troveManager = new TroveManagerClient(
        this.#options(endpoint, branch.contracts.troveManager),
      );
      const sortedTroves = new SortedTrovesClient(
        this.#options(endpoint, branch.contracts.sortedTroves),
      );
      const priceFeed = new ProductionPriceFeedClient(
        this.#options(endpoint, branch.contracts.priceFeed),
      );

      const [
        latestLedger,
        riskTx,
        shutdownTx,
        activeTx,
        zombieTx,
        branchVersionTx,
        troveVersionTx,
        sortedVersionTx,
        priceFeedVersionTx,
        stabilityPoolDeposits,
        bootstrappingTx,
        mintingDebtAllowedTx,
        pauseGuardianTx,
      ] = await Promise.all([
        latestLedgerSequence(endpoint.server),
        branchManager.risk_parameters(),
        branchManager.shutdown_time(),
        troveManager.active_count(),
        troveManager.last_zombie_trove(),
        branchManager.version(),
        troveManager.version(),
        sortedTroves.version(),
        priceFeed.version(),
        readContractI128(
          endpoint,
          this.viewerPublicKey,
          this.deployment.networkPassphrase,
          branch.contracts.stabilityPool,
          "total_deposits",
        ),
        branchManager.bootstrapping(),
        branchManager.minting_debt_allowed(),
        branchManager.pause_guardian(),
      ]);

      const shutdownTime = unwrap(shutdownTx.result);
      let effectivePrice: bigint;
      let priceFeedUpdatedAt: bigint | null = null;
      if (shutdownTime > 0n) {
        effectivePrice = unwrap((await branchManager.shutdown_price()).result);
      } else {
        const fetched = unwrap((await branchManager.fetch_price()).result);
        if (fetched.new_failure) throw mainnetPriceFailure();
        effectivePrice = fetched.price.price;
        priceFeedUpdatedAt = fetched.price.updated_at;
      }
      if (effectivePrice <= 0n) throw new Error("Lucent effective price must be positive");

      return {
        ledger: BigInt(latestLedger),
        effectivePrice,
        priceFeedUpdatedAt,
        shutdown: shutdownTime > 0n,
        bootstrapping: bootstrappingTx.result,
        mintingDebtAllowed: unwrap(mintingDebtAllowedTx.result),
        pauseGuardian: unwrap(pauseGuardianTx.result),
        risk: {
          minimumCollateralRatio: unwrap(riskTx.result).minimum_collateral_ratio,
        },
        activeCount: unwrap(activeTx.result),
        lastZombieTrove: unwrap(zombieTx.result) ?? null,
        stabilityPoolDeposits,
        versions: {
          branchManager: branchVersionTx.result,
          troveManager: troveVersionTx.result,
          sortedTroves: sortedVersionTx.result,
          priceFeed: priceFeedVersionTx.result,
        },
      };
    });
  }

  async readSortedTroveIds(branch: NormalizedBranch, maxNodes: number): Promise<SortedTroveIds> {
    return this.rpcPool.withEndpoint("walk sorted troves", async (endpoint) => {
      const client = new SortedTrovesClient(this.#options(endpoint, branch.contracts.sortedTroves));
      const [headTx, sizeTx] = await Promise.all([client.head(), client.size()]);
      const declaredSize = unwrap(sizeTx.result);
      const ids: number[] = [];
      const visited = new Set<number>();
      let current = unwrap(headTx.result) ?? null;
      while (current !== null) {
        assertU32(current, "sorted trove ID");
        if (visited.has(current)) {
          throw new Error(`SortedTroves cycle detected at trove ${current}`);
        }
        if (ids.length >= maxNodes) {
          throw new Error(`SortedTroves traversal exceeded ${maxNodes} nodes`);
        }
        visited.add(current);
        ids.push(current);
        current = (await client.next({ trove_id: current })).result ?? null;
      }
      if (BigInt(ids.length) !== declaredSize) {
        throw new Error(
          `SortedTroves size mismatch: walked ${ids.length}, contract reports ${declaredSize}`,
        );
      }
      return { ids, declaredSize };
    });
  }

  async readLatestTrove(branch: NormalizedBranch, troveId: number): Promise<LatestTrove> {
    assertU32(troveId, "troveId");
    return this.rpcPool.withEndpoint(`read trove ${troveId}`, async (endpoint) => {
      const client = new TroveManagerClient(this.#options(endpoint, branch.contracts.troveManager));
      const value = unwrap((await client.latest_trove({ trove_id: troveId })).result);
      return {
        id: value.trove.id,
        status: statusName(value.trove.status),
        entireCollateral: value.entire_collateral,
        entireDebt: value.entire_debt,
        annualInterestRate: value.trove.annual_interest_rate,
        updatedAt: value.trove.updated_at,
      };
    });
  }
}
