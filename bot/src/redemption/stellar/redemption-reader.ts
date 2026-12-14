import { Client as ContractClient, type Result } from "@stellar/stellar-sdk/contract";

import type {
  NormalizedBranch,
  NormalizedDeployment,
} from "../../shared/config/deployment-types.js";
import { collateralRatio } from "../../shared/domain/precision.js";
import type { TroveStatus } from "../../shared/domain/trove.js";
import { Client as BranchManagerClient } from "../../shared/stellar/generated/branch_manager/src/index.js";
import {
  Client as CollateralRegistryClient,
  type Branch as RegisteredBranch,
} from "../../shared/stellar/generated/collateral_registry/src/index.js";
import { Client as SortedTrovesClient } from "../../shared/stellar/generated/sorted_troves/src/index.js";
import {
  type LatestTrove as GeneratedLatestTrove,
  Client as TroveManagerClient,
} from "../../shared/stellar/generated/trove_manager/src/index.js";
import { latestLedgerSequence } from "../../shared/stellar/ledger-sequence.js";
import {
  decodeRedemptionView,
  redemptionViewArguments,
} from "../../shared/stellar/lens/lens-codec.js";
import { LensGuard, assertLensWasmHash } from "../../shared/stellar/lens/lens-guard.js";
import type { LensRuntime } from "../../shared/stellar/lens/lens-runtime.js";
import { requireLensResult, simulateLensView } from "../../shared/stellar/lens/lens-simulation.js";
import type { RpcEndpoint, RpcPool } from "../../shared/stellar/rpc-pool.js";
import { U32_MAX, redemptionBatchLimit } from "../domain/batching.js";
import {
  RATE_SCALE,
  type RedemptionBranchInput,
  type RedemptionRouting,
  type RedemptionTarget,
  projectRedemption,
  routeRedemption,
} from "../domain/routing.js";
import type {
  RedemptionBranchSnapshot,
  RedemptionReader,
  RedemptionSnapshot,
} from "../ports/redemption-reader.js";
import {
  type SnapshotParts,
  ratesFromLens,
  snapshotFingerprint,
  snapshotPartsFromLens,
} from "./lens-snapshot.js";
import { redemptionCompatibility } from "./supported-deployments.js";

/** The contract's `MAX_BRANCHES`: a registry with more branches is read individually. */
const LENS_MAX_BRANCHES = 5;

export const SUPPORTED_COLLATERAL_REGISTRY_VERSION = 9;

function unwrap<T>(value: Result<T>): T {
  if (value.isErr()) {
    const contractError = value.unwrapErr();
    throw new Error(`Lucent contract error: ${contractError.message || "unknown"}`);
  }
  return value.unwrap();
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

function registeredBranchMatches(expected: NormalizedBranch, actual: RegisteredBranch): boolean {
  return (
    actual.token === expected.collateralSac &&
    actual.branch_manager === expected.contracts.branchManager &&
    actual.trove_manager === expected.contracts.troveManager &&
    actual.active_pool === expected.contracts.activePool &&
    actual.borrower_operations === expected.contracts.borrowerOperations &&
    actual.stability_pool === expected.contracts.stabilityPool &&
    actual.trove_nft === expected.contracts.troveNft
  );
}

export type LedgerBoundedRead<T> = {
  value: T;
  ledgerStart: number;
  ledgerEnd: number;
  ledgerSpan: number;
};

export async function readWithinLedgerSpan<T>(
  getLatestLedger: () => Promise<number>,
  read: (ledger: number) => Promise<T>,
  maximumLedgerSpan = 1,
  maximumAttempts = 3,
): Promise<LedgerBoundedRead<T>> {
  if (!Number.isInteger(maximumLedgerSpan) || maximumLedgerSpan < 0) {
    throw new RangeError("maximumLedgerSpan must be a non-negative integer");
  }
  if (!Number.isInteger(maximumAttempts) || maximumAttempts < 1) {
    throw new RangeError("maximumAttempts must be a positive integer");
  }
  let lastStart = 0;
  let lastEnd = 0;
  for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
    lastStart = await getLatestLedger();
    const value = await read(lastStart);
    lastEnd = await getLatestLedger();
    if (lastEnd < lastStart) {
      throw new Error(`redemption RPC ledger moved backwards (${lastStart} -> ${lastEnd})`);
    }
    const ledgerSpan = lastEnd - lastStart;
    if (ledgerSpan <= maximumLedgerSpan) {
      return { value, ledgerStart: lastStart, ledgerEnd: lastEnd, ledgerSpan };
    }
  }
  throw new Error(
    `redemption snapshot exceeded its ledger-span limit (${lastStart} -> ${lastEnd}) after ${maximumAttempts} attempts`,
  );
}

export class StellarRedemptionReader implements RedemptionReader {
  private readonly branchClients = new Map<
    string,
    Promise<ContractClient & Pick<BranchManagerClient, "redemption_state" | "redemption_price">>
  >();
  readonly #guard: LensGuard | null;

  constructor(
    private readonly deployment: NormalizedDeployment,
    private readonly viewerPublicKey: string,
    private readonly rpcPool: RpcPool,
    private readonly headers: Record<string, string>,
    private readonly lens: LensRuntime | null = null,
  ) {
    this.#guard = lens
      ? new LensGuard(
          lens.config,
          lens.observer,
          (reason, detail) => lens.onFallback?.("redemption", reason, detail),
          () => lens.onRecovered?.("redemption"),
          lens.clock,
        )
      : null;
  }

  monitoringNotes(): string[] {
    const note = this.#guard?.note();
    return note ? [note] : [];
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

  async #branchClient(endpoint: RpcEndpoint, branch: NormalizedBranch) {
    const options = this.#options(endpoint, branch.contracts.branchManager);
    const compatibility = redemptionCompatibility(this.deployment.sourceCommit);
    const key = `${endpoint.url}:${branch.contracts.branchManager}`;
    let client = this.branchClients.get(key);
    if (!client) {
      // The new shutdown field requires the reviewed ABI, not the legacy binding.
      client = ContractClient.fromWasmHash(
        compatibility.contracts.branchManager.hashes[0]!,
        options,
      ) as Promise<
        ContractClient & Pick<BranchManagerClient, "redemption_state" | "redemption_price">
      >;
      this.branchClients.set(key, client);
    }
    try {
      return await client;
    } catch (error) {
      this.branchClients.delete(key);
      throw error;
    }
  }

  async #readTargets(
    endpoint: RpcEndpoint,
    branch: NormalizedBranch,
    price: bigint,
    limit: number,
    remainingDebt: bigint,
    deadline: number,
  ): Promise<RedemptionTarget[]> {
    const troveManager = new TroveManagerClient(
      this.#options(endpoint, branch.contracts.troveManager),
    );
    const sortedTroves = new SortedTrovesClient(
      this.#options(endpoint, branch.contracts.sortedTroves),
    );
    const [zombieTx, headTx] = await Promise.all([
      troveManager.last_zombie_trove(),
      sortedTroves.head(),
    ]);
    const head = unwrap(headTx.result) ?? null;
    let troveId = unwrap(zombieTx.result) ?? head;
    const targets: RedemptionTarget[] = [];
    const seen = new Set<number>();
    while (troveId !== null && targets.length < limit && remainingDebt > 0n) {
      if (Date.now() >= deadline) throw new Error("redemption snapshot deadline exceeded");
      if (seen.has(troveId)) throw new Error("cyclic redemption order");
      seen.add(troveId);
      const latest = unwrap((await troveManager.latest_trove({ trove_id: troveId })).result);
      const status = statusName(latest.trove.status);
      const ratio = collateralRatio(latest.entire_collateral, latest.entire_debt, price);
      const eligible =
        (status === "Active" || status === "Zombie") &&
        latest.entire_debt > 0n &&
        ratio !== null &&
        ratio >= RATE_SCALE;
      targets.push({
        troveId,
        status,
        entireCollateral: latest.entire_collateral,
        entireDebt: latest.entire_debt,
        annualInterestRate: latest.trove.annual_interest_rate,
        collateralRatio: ratio,
        eligible,
      });
      if (eligible) remainingDebt -= latest.entire_debt;
      if (targets.length < limit && remainingDebt > 0n) {
        troveId =
          status === "Zombie"
            ? head
            : ((await sortedTroves.next({ trove_id: troveId })).result ?? null);
      }
    }
    return targets;
  }

  async latestLedger(): Promise<bigint> {
    return this.rpcPool.withEndpoint("read latest redemption ledger", async (endpoint) =>
      BigInt(await latestLedgerSequence(endpoint.server)),
    );
  }

  /**
   * The snapshot for the redemption MONITOR (readiness, quotes on the API), which may come from one
   * lens simulation, cross-checked against `readSnapshot`. Execution, preflight and the cycle
   * planner call `readSnapshot` and never this: every value that is signed or sized is read
   * individually from the protocol contracts.
   */
  async readMonitoringSnapshot(
    requestedDebt: bigint,
    maxIterations = U32_MAX,
    deadline = Date.now() + 15_000,
  ): Promise<RedemptionSnapshot> {
    const lens = this.lens;
    const guard = this.#guard;
    if (!lens || !guard || this.deployment.branches.length > LENS_MAX_BRANCHES) {
      return this.readSnapshot(requestedDebt, maxIterations, deadline);
    }
    return guard.read({
      direct: () => this.readSnapshot(requestedDebt, maxIterations, deadline),
      lens: () => this.#readSnapshotThroughLens(lens, requestedDebt, maxIterations, deadline),
      equal: (left, right) => snapshotFingerprint(left) === snapshotFingerprint(right),
      verifyHash: async () => {
        const wasm = await this.rpcPool.withEndpoint("verify lens Wasm", (endpoint) =>
          endpoint.server.getContractWasmByContractId(lens.config.contractId),
        );
        assertLensWasmHash(wasm, lens.config.wasmHash);
      },
    });
  }

  async #readSnapshotThroughLens(
    lens: LensRuntime,
    requestedDebt: bigint,
    maxIterations: number,
    deadline: number,
  ): Promise<RedemptionSnapshot> {
    if (Date.now() >= deadline) throw new Error("redemption snapshot deadline exceeded");
    const expectedRegistryVersion = redemptionCompatibility(
      this.deployment.sourceCommit,
    ).registryVersion;
    const simulation = await this.rpcPool.withEndpoint(
      "read redemption snapshot through lens",
      (endpoint) =>
        simulateLensView(
          endpoint,
          this.viewerPublicKey,
          this.deployment.networkPassphrase,
          lens.config.contractId,
          "redemption_view",
          redemptionViewArguments({
            registry: this.deployment.collateralRegistry,
            branches: this.deployment.branches.map((branch) => ({
              token: branch.collateralSac,
              branchManager: branch.contracts.branchManager,
              troveManager: branch.contracts.troveManager,
              sortedTroves: branch.contracts.sortedTroves,
            })),
            requestedDebt,
            maxTargets: lens.config.maxTargets,
          }),
        ),
    );
    const { retval, latestLedger } = requireLensResult(simulation);
    const view = decodeRedemptionView(retval);
    const parts: SnapshotParts = snapshotPartsFromLens({
      view,
      deployment: this.deployment,
      requestedDebt,
      maxIterations,
      registeredBranchMatches,
    });
    const iterations = redemptionBatchLimit(
      Math.min(parts.iterationLimit, maxIterations),
      parts.tokens.length,
    );
    const body = await this.#complete(
      parts,
      requestedDebt,
      expectedRegistryVersion,
      iterations,
      deadline,
      async (routing) => ratesFromLens(view, this.deployment, routing),
    );
    // One simulation runs at one ledger: the span is zero by construction.
    return {
      ...body,
      ledger: BigInt(latestLedger),
      ledgerStart: BigInt(latestLedger),
      ledgerEnd: BigInt(latestLedger),
      ledgerSpan: 0,
    };
  }

  async readSnapshot(
    requestedDebt: bigint,
    maxIterations = U32_MAX,
    deadline = Date.now() + 15_000,
  ): Promise<RedemptionSnapshot> {
    const expectedRegistryVersion = redemptionCompatibility(
      this.deployment.sourceCommit,
    ).registryVersion;
    return this.rpcPool.withEndpoint("read redemption snapshot", async (endpoint) => {
      const bounded = await readWithinLedgerSpan(
        () => latestLedgerSequence(endpoint.server),
        async () => {
          if (Date.now() >= deadline) throw new Error("redemption snapshot deadline exceeded");
          const registry = new CollateralRegistryClient(
            this.#options(endpoint, this.deployment.collateralRegistry),
          );
          const [versionTx, starUsdTx, tokensTx, baseRateTx, decayedBaseRateTx, limitTx] =
            await Promise.all([
              registry.version(),
              registry.star_usd(),
              registry.get_tokens(),
              registry.base_rate(),
              registry.decayed_base_rate(),
              registry.redemption_iteration_limit(),
            ]);
          const tokens = tokensTx.result;
          const iterations = redemptionBatchLimit(
            Math.min(limitTx.result, maxIterations),
            tokens.length,
          );
          const rawBranches = await Promise.all(
            this.deployment.branches.map(
              async (
                branch,
              ): Promise<
                RedemptionBranchInput & {
                  branchManager: string;
                  registeredBranchMatchesDeployment: boolean;
                }
              > => {
                const branchManager = await this.#branchClient(endpoint, branch);
                const [registeredTx, activeTx, stateTx] = await Promise.all([
                  registry.get_branch({ token: branch.collateralSac }),
                  registry.is_branch_active({ token: branch.collateralSac }),
                  branchManager.redemption_state(),
                ]);
                const registered = unwrap(registeredTx.result);
                const state = unwrap(stateTx.result);
                const [targets, redemptionPrice] = await Promise.all([
                  this.#readTargets(
                    endpoint,
                    branch,
                    state.price,
                    iterations,
                    requestedDebt,
                    deadline,
                  ),
                  state.redeemable
                    ? branchManager.redemption_price().then((tx) => unwrap(tx.result))
                    : Promise.resolve(state.price),
                ]);
                return {
                  id: branch.id,
                  token: branch.collateralSac,
                  branchManager: registered.branch_manager,
                  registeredBranchMatchesDeployment: registeredBranchMatches(branch, registered),
                  active: unwrap(activeTx.result),
                  redeemable: state.redeemable,
                  totalDebt: state.total_debt,
                  unbackedDebt: state.unbacked_debt,
                  price: state.price,
                  redemptionPrice,
                  feeFloor: state.redemption_fee_floor,
                  target: targets[0] ?? null,
                  targets,
                };
              },
            ),
          );
          return this.#complete(
            {
              registryVersion: versionTx.result,
              starUsd: unwrap(starUsdTx.result),
              tokens,
              baseRate: unwrap(baseRateTx.result),
              decayedBaseRate: unwrap(decayedBaseRateTx.result),
              iterationLimit: limitTx.result,
              rawBranches,
            },
            requestedDebt,
            expectedRegistryVersion,
            iterations,
            deadline,
            async (routing) => {
              const rates = new Map<string, bigint>();
              await Promise.all(
                rawBranches.map(async (branch) => {
                  const allocation = routing.allocations.find(
                    (candidate) => candidate.token === branch.token,
                  );
                  if (!allocation || allocation.amount === 0n) return;
                  const rateTx = await registry.preview_branch_redemption_rate({
                    token: branch.token,
                    amount: routing.allocatedDebt,
                  });
                  rates.set(branch.token, unwrap(rateTx.result));
                }),
              );
              return rates;
            },
          );
        },
      );
      return {
        ...bounded.value,
        ledger: BigInt(bounded.ledgerEnd),
        ledgerStart: BigInt(bounded.ledgerStart),
        ledgerEnd: BigInt(bounded.ledgerEnd),
        ledgerSpan: bounded.ledgerSpan,
      };
    });
  }

  /**
   * Routing, rates, blockers and projection from the raw inputs. One implementation serves the
   * individual and the lens read, so the two cannot drift apart in how a snapshot is judged.
   */
  async #complete(
    parts: SnapshotParts,
    requestedDebt: bigint,
    expectedRegistryVersion: number,
    iterations: number,
    deadline: number,
    ratesFor: (routing: RedemptionRouting) => Promise<Map<string, bigint>>,
  ): Promise<Omit<RedemptionSnapshot, "ledger" | "ledgerStart" | "ledgerEnd" | "ledgerSpan">> {
    const { rawBranches, tokens } = parts;
    const expectedTokens = this.deployment.branches.map((branch) => branch.collateralSac);
    const topologyMatchesDeployment =
      tokens.length === expectedTokens.length &&
      tokens.every((token, index) => token === expectedTokens[index]);
    const routing = routeRedemption(requestedDebt, rawBranches);
    const rates =
      routing.allocatedDebt > 0n && routing.totalDebt > 0n
        ? await ratesFor(routing)
        : new Map<string, bigint>();

    const branches: RedemptionBranchSnapshot[] = rawBranches.map((branch) => ({
      ...branch,
      allocation:
        routing.allocations.find((candidate) => candidate.token === branch.token)?.amount ?? 0n,
      redemptionRate: rates.get(branch.token) ?? null,
    }));
    const blockedReasons: string[] = [];
    if (parts.registryVersion !== expectedRegistryVersion) {
      blockedReasons.push(`unsupported CollateralRegistry version ${parts.registryVersion}`);
    }
    if (parts.starUsd !== this.deployment.starUsd.sac) {
      blockedReasons.push(`registry starUSD ${parts.starUsd} does not match deployment manifest`);
    }
    if (!topologyMatchesDeployment) {
      blockedReasons.push("registry token order/topology does not match the deployment manifest");
    }
    for (const branch of branches) {
      if (!branch.registeredBranchMatchesDeployment) {
        blockedReasons.push(`registered ${branch.id} branch does not match deployment contracts`);
      }
      if (!branch.active) blockedReasons.push(`${branch.id} branch is inactive`);
      if (!branch.redeemable) blockedReasons.push(`${branch.id} branch is not redeemable`);
      // Separate simulations may straddle a ledger boundary.
      if ((branch.redemptionPrice ?? branch.price) < branch.price) {
        blockedReasons.push(`${branch.id} prices changed between reads; refresh the snapshot`);
      }
    }
    if (routing.totalDebt <= 0n || routing.allocatedDebt <= 0n) {
      blockedReasons.push("registry has no redeemable debt");
    }

    if (Date.now() >= deadline) throw new Error("redemption snapshot deadline exceeded");
    return {
      observedAt: new Date().toISOString(),
      registry: this.deployment.collateralRegistry,
      registryVersion: parts.registryVersion,
      expectedRegistryVersion,
      registryVersionSupported: parts.registryVersion === expectedRegistryVersion,
      starUsd: parts.starUsd,
      starUsdMatchesDeployment: parts.starUsd === this.deployment.starUsd.sac,
      tokens,
      topologyMatchesDeployment,
      baseRate: parts.baseRate,
      decayedBaseRate: parts.decayedBaseRate,
      iterationLimit: parts.iterationLimit,
      routing,
      branches,
      projection:
        blockedReasons.length === 0
          ? projectRedemption(routing, rawBranches, rates, iterations)
          : null,
      blockedReasons,
    };
  }
}
