import type {
  NormalizedBranch,
  NormalizedDeployment,
} from "../../shared/config/deployment-types.js";
import { collateralRatio } from "../../shared/domain/precision.js";
import {
  LensDecodeError,
  type RedemptionLensBranchView,
  type RedemptionLensView,
  SUPPORTED_LENS_VERSION,
  requireValue,
} from "../../shared/stellar/lens/lens-codec.js";
import { LensIncompleteError, LensMismatchError } from "../../shared/stellar/lens/lens-guard.js";
import { redemptionBatchLimit } from "../domain/batching.js";
import {
  RATE_SCALE,
  type RedemptionBranchInput,
  type RedemptionRouting,
  type RedemptionTarget,
} from "../domain/routing.js";
import type { RedemptionSnapshot } from "../ports/redemption-reader.js";

/** The CollateralRegistry values and per-branch inputs a snapshot is assembled from. */
export type SnapshotParts = {
  registryVersion: number;
  starUsd: string;
  tokens: string[];
  baseRate: bigint;
  decayedBaseRate: bigint;
  iterationLimit: number;
  rawBranches: Array<
    RedemptionBranchInput & {
      branchManager: string;
      registeredBranchMatchesDeployment: boolean;
    }
  >;
};

type RegisteredBranchCheck = (
  expected: NormalizedBranch,
  actual: {
    token: string;
    trove_manager: string;
    trove_nft: string;
    stability_pool: string;
    borrower_operations: string;
    active_pool: string;
    branch_manager: string;
  },
) => boolean;

/**
 * The troves a redemption would visit, from the lens's walk, cut with exactly the rule the
 * individual reader applies: stop at `limit` troves or once the eligible debt covers the request.
 * If the lens's walk ends before that rule is satisfied and more troves follow, the answer is
 * incomplete and the caller reads on individually.
 */
function targetsFromWalk(
  branch: RedemptionLensBranchView,
  price: bigint,
  limit: number,
  requestedDebt: bigint,
): RedemptionTarget[] {
  const zombie = requireValue("last_zombie_trove", branch.lastZombieTrove);
  const head = requireValue("head", branch.head);
  const first = branch.targets[0]?.troveId ?? null;
  if (first !== (zombie ?? head)) {
    throw new LensDecodeError("lens walk does not start at the zombie trove or the head");
  }
  const targets: RedemptionTarget[] = [];
  const seen = new Set<number>();
  let remainingDebt = requestedDebt;
  for (const item of branch.targets) {
    if (targets.length >= limit || remainingDebt <= 0n) return targets;
    if (seen.has(item.troveId)) throw new Error("cyclic redemption order");
    seen.add(item.troveId);
    const latest = requireValue(`trove ${item.troveId}`, item.trove);
    if (latest.id !== item.troveId) {
      throw new LensDecodeError(`lens returned trove ${latest.id} for ${item.troveId}`);
    }
    const ratio = collateralRatio(latest.entireCollateral, latest.entireDebt, price);
    const eligible =
      (latest.status === "Active" || latest.status === "Zombie") &&
      latest.entireDebt > 0n &&
      ratio !== null &&
      ratio >= RATE_SCALE;
    targets.push({
      troveId: item.troveId,
      status: latest.status,
      entireCollateral: latest.entireCollateral,
      entireDebt: latest.entireDebt,
      annualInterestRate: latest.annualInterestRate,
      collateralRatio: ratio,
      eligible,
    });
    if (eligible) remainingDebt -= latest.entireDebt;
  }
  if (targets.length < limit && remainingDebt > 0n) {
    if (branch.walkEnd.kind === "truncated") {
      throw new LensIncompleteError(
        "the lens walk ended before the redemption needed no more troves",
      );
    }
    if (branch.walkEnd.kind === "failed") {
      throw new LensDecodeError(`lens walk failed with code ${branch.walkEnd.code}`);
    }
  }
  return targets;
}

export function snapshotPartsFromLens(input: {
  view: RedemptionLensView;
  deployment: NormalizedDeployment;
  requestedDebt: bigint;
  maxIterations: number;
  registeredBranchMatches: RegisteredBranchCheck;
}): SnapshotParts {
  const { view, deployment } = input;
  if (view.lensVersion !== SUPPORTED_LENS_VERSION) {
    throw new LensDecodeError(`unsupported lens version ${view.lensVersion}`);
  }
  if (view.branches.length !== deployment.branches.length) {
    throw new LensDecodeError("lens returned a different number of branches than were asked for");
  }
  const tokens = requireValue("tokens", view.tokens);
  const limit = redemptionBatchLimit(
    Math.min(requireValue("iteration_limit", view.iterationLimit), input.maxIterations),
    tokens.length,
  );
  const rawBranches = deployment.branches.map((branch, index) => {
    const lens = view.branches[index];
    if (!lens || lens.token !== branch.collateralSac) {
      throw new LensDecodeError("lens returned branches in a different order than asked");
    }
    const registered = requireValue("registered", lens.registered);
    const state = requireValue("state", lens.state);
    const targets = targetsFromWalk(lens, state.price, limit, input.requestedDebt);
    return {
      id: branch.id,
      token: branch.collateralSac,
      branchManager: registered.branchManager,
      registeredBranchMatchesDeployment: input.registeredBranchMatches(branch, {
        token: registered.token,
        trove_manager: registered.troveManager,
        trove_nft: registered.troveNft,
        stability_pool: registered.stabilityPool,
        borrower_operations: registered.borrowerOperations,
        active_pool: registered.activePool,
        branch_manager: registered.branchManager,
      }),
      active: requireValue("active", lens.active),
      redeemable: state.redeemable,
      totalDebt: state.totalDebt,
      unbackedDebt: state.unbackedDebt,
      price: state.price,
      redemptionPrice: state.redeemable
        ? requireValue("redemption_price", lens.redemptionPrice)
        : state.price,
      feeFloor: state.redemptionFeeFloor,
      target: targets[0] ?? null,
      targets,
    };
  });
  return {
    registryVersion: requireValue("registry_version", view.registryVersion),
    starUsd: requireValue("star_usd", view.starUsd),
    tokens,
    baseRate: requireValue("base_rate", view.baseRate),
    decayedBaseRate: requireValue("decayed_base_rate", view.decayedBaseRate),
    iterationLimit: requireValue("iteration_limit", view.iterationLimit),
    rawBranches,
  };
}

/**
 * The rates at the allocated amount, from the lens. The lens derived that amount itself; the keeper
 * has already derived it from the same states, and a difference is a lens that disagrees with the
 * keeper's own routing, so the view is not used.
 */
export function ratesFromLens(
  view: RedemptionLensView,
  deployment: NormalizedDeployment,
  routing: RedemptionRouting,
): Map<string, bigint> {
  const allocated = requireValue("allocated_debt", view.allocatedDebt);
  if (allocated !== routing.allocatedDebt) {
    throw new LensMismatchError(
      `lens allocated ${allocated} but the keeper's routing allocated ${routing.allocatedDebt}`,
    );
  }
  const rates = new Map<string, bigint>();
  deployment.branches.forEach((branch, index) => {
    const allocation = routing.allocations.find(
      (candidate) => candidate.token === branch.collateralSac,
    );
    if (!allocation || allocation.amount === 0n) return;
    const lens = view.branches[index];
    if (!lens) throw new LensDecodeError("lens branch is missing");
    rates.set(branch.collateralSac, requireValue("rate_preview", lens.ratePreview));
  });
  return rates;
}

/**
 * A canonical text form of a snapshot's chain-derived content, for the cross-check. Observation
 * time and ledger numbers differ between two honest reads and are left out; every value a
 * redemption decision could depend on is in.
 */
export function snapshotFingerprint(snapshot: RedemptionSnapshot): string {
  const {
    observedAt: _observedAt,
    ledger: _ledger,
    ledgerStart: _ledgerStart,
    ledgerEnd: _ledgerEnd,
    ledgerSpan: _ledgerSpan,
    ...content
  } = snapshot;
  return canonical(content);
}

function canonical(value: unknown): string {
  if (typeof value === "bigint") return `${value}n`;
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}
