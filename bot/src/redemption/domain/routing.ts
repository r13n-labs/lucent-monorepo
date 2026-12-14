import { assertNonNegativeI128 } from "../../shared/domain/precision.js";
import { RATE_SCALE, type TroveStatus } from "../../shared/domain/trove.js";
export { RATE_SCALE } from "../../shared/domain/trove.js";

export type RedemptionTarget = {
  troveId: number;
  status: TroveStatus;
  entireCollateral: bigint;
  entireDebt: bigint;
  annualInterestRate: bigint;
  collateralRatio: bigint | null;
  eligible: boolean;
};

export type RedemptionBranchInput = {
  id: string;
  token: string;
  active: boolean;
  redeemable: boolean;
  totalDebt: bigint;
  unbackedDebt: bigint;
  price: bigint;
  redemptionPrice?: bigint;
  feeFloor: bigint;
  target: RedemptionTarget | null;
  targets?: RedemptionTarget[];
};

export type RedemptionAllocation = {
  branchId: string;
  token: string;
  amount: bigint;
};

export type RedemptionRouting = {
  requestedDebt: bigint;
  allocatedDebt: bigint;
  totalDebt: bigint;
  totalRedeemableDebt: bigint;
  totalUnbackedDebt: bigint;
  usingUnbackedDebt: boolean;
  allocations: RedemptionAllocation[];
};

export type ProjectedRedemption = {
  redeemedDebt: bigint;
  collateralSent: bigint;
  collateralFee: bigint;
  branchesUsed: number;
  iterations: number;
  targetBranchId: string | null;
  targetTroveId: number | null;
};

function assertRate(value: bigint, field: string): void {
  if (value < 0n || value > RATE_SCALE) {
    throw new RangeError(`${field} must be between zero and RATE_SCALE`);
  }
}

export function routeRedemption(
  requestedDebt: bigint,
  branches: readonly RedemptionBranchInput[],
): RedemptionRouting {
  assertNonNegativeI128(requestedDebt, "requestedDebt");
  if (requestedDebt === 0n) throw new RangeError("requestedDebt must be positive");

  let totalDebt = 0n;
  let totalRedeemableDebt = 0n;
  let totalUnbackedDebt = 0n;
  for (const branch of branches) {
    assertNonNegativeI128(branch.totalDebt, `${branch.id}.totalDebt`);
    assertNonNegativeI128(branch.unbackedDebt, `${branch.id}.unbackedDebt`);
    assertNonNegativeI128(branch.price, `${branch.id}.price`);
    assertRate(branch.feeFloor, `${branch.id}.feeFloor`);
    if (!branch.active) continue;
    totalDebt += branch.totalDebt;
    if (!branch.redeemable || branch.totalDebt === 0n) continue;
    totalRedeemableDebt += branch.totalDebt;
    totalUnbackedDebt += branch.unbackedDebt;
  }

  const usingUnbackedDebt = totalUnbackedDebt > 0n;
  const totalWeight = usingUnbackedDebt ? totalUnbackedDebt : totalRedeemableDebt;
  const allocatedDebt = usingUnbackedDebt
    ? requestedDebt < totalWeight
      ? requestedDebt
      : totalWeight
    : totalWeight > 0n
      ? requestedDebt
      : 0n;
  let remainingDebt = allocatedDebt;
  let remainingWeight = totalWeight;
  const allocations: RedemptionAllocation[] = [];

  for (const branch of branches) {
    const eligible = branch.active && branch.redeemable && branch.totalDebt > 0n;
    const weight = eligible ? (usingUnbackedDebt ? branch.unbackedDebt : branch.totalDebt) : 0n;
    let amount = 0n;
    if (remainingDebt > 0n && remainingWeight > 0n && weight > 0n) {
      amount = (remainingDebt * weight) / remainingWeight;
      remainingDebt -= amount;
      remainingWeight -= weight;
    }
    allocations.push({ branchId: branch.id, token: branch.token, amount });
  }

  return {
    requestedDebt,
    allocatedDebt,
    totalDebt,
    totalRedeemableDebt,
    totalUnbackedDebt,
    usingUnbackedDebt,
    allocations,
  };
}

export function projectRedemption(
  routing: RedemptionRouting,
  branches: readonly RedemptionBranchInput[],
  redemptionRates: ReadonlyMap<string, bigint>,
  maxIterations = 1,
): ProjectedRedemption {
  const result: ProjectedRedemption = {
    redeemedDebt: 0n,
    collateralSent: 0n,
    collateralFee: 0n,
    branchesUsed: 0,
    iterations: 0,
    targetBranchId: null,
    targetTroveId: null,
  };
  // Multiple-asset profitability is intentionally not inferred by summing token units.
  const limit = branches.length === 1 ? maxIterations : 1;
  for (const allocation of routing.allocations) {
    if (allocation.amount === 0n) continue;
    const branch = branches.find((candidate) => candidate.token === allocation.token);
    if (!branch) throw new Error(`missing branch input for ${allocation.token}`);
    if (!branch.target) continue;
    result.targetBranchId = branch.id;
    result.targetTroveId = branch.target.troveId;
    for (const target of branch.targets ?? [branch.target]) {
      if (result.iterations >= limit || result.redeemedDebt >= allocation.amount) break;
      result.iterations++;
      if (!target.eligible || target.entireDebt === 0n) continue;
      if (branch.price <= 0n) throw new RangeError(`${branch.id}.price must be positive`);
      const rate = redemptionRates.get(branch.token);
      if (rate === undefined) throw new Error(`missing redemption rate for ${branch.token}`);
      assertRate(rate, `${branch.id}.redemptionRate`);
      const remaining = allocation.amount - result.redeemedDebt;
      const debt = target.entireDebt < remaining ? target.entireDebt : remaining;
      const redemptionPrice = branch.redemptionPrice ?? branch.price;
      assertNonNegativeI128(redemptionPrice, `${branch.id}.redemptionPrice`);
      if (redemptionPrice < branch.price)
        throw new RangeError("redemption price cannot be below valuation price");
      const collateral = (debt * RATE_SCALE) / redemptionPrice;
      const fee = (collateral * rate) / RATE_SCALE;
      result.redeemedDebt += debt;
      result.collateralSent += collateral - fee;
      result.collateralFee += fee;
    }
    result.branchesUsed = result.redeemedDebt > 0n ? 1 : 0;
    return result;
  }
  return result;
}
