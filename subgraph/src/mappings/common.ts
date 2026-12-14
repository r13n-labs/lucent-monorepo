import {
  Branch,
  BranchContract,
  BorrowerInfo,
  InterestRateBracket,
  StabilityPool,
  Token,
  Trove,
  TroveEvent,
  TroveEventKind,
  TroveStatus,
} from "../types";
import {
  ADDRESSES,
  PRIMARY_BRANCH_ID,
  PRIMARY_BRANCH_INDEX,
  flooredRate,
  RATE_SCALE,
  HISTORY_MODE,
} from "../config";
import { DecodedEvent, asBigInt } from "../decode/scval";

/**
 * Which branch a contract belongs to.
 *
 * Every per-branch contract in the current deployment maps to the single
 * native-XLM branch. When `branch/activated` introduces more branches the
 * registry handler records them, and this map is extended from the Branch
 * entity's stored addresses.
 */
const CONTRACT_TO_BRANCH = new Map<string, string>();
for (const address of Object.values(ADDRESSES.contracts)) {
  CONTRACT_TO_BRANCH.set(address, PRIMARY_BRANCH_ID);
}
CONTRACT_TO_BRANCH.set(ADDRESSES.assets.starUsdSac, PRIMARY_BRANCH_ID);
CONTRACT_TO_BRANCH.set(ADDRESSES.assets.nativeXlmSac, PRIMARY_BRANCH_ID);

export async function branchIdFor(contractId: string): Promise<string> {
  const branch = CONTRACT_TO_BRANCH.get(contractId) ?? (await BranchContract.get(contractId))?.branchId;
  if (!branch) throw new Error(`Unregistered branch contract: ${contractId}`);
  return branch;
}

export async function registerBranchContract(contractId: string, branchId: string, role: string): Promise<void> {
  const existing = await BranchContract.get(contractId);
  const fixed = CONTRACT_TO_BRANCH.get(contractId);
  if (fixed && ADDRESSES.contracts[role as keyof typeof ADDRESSES.contracts] !== contractId) {
    throw new Error(`Contract ${contractId} does not match manifest role ${role}`);
  }
  if ((fixed && fixed !== branchId) || (existing && (existing.branchId !== branchId || existing.role !== role))) {
    throw new Error(`Contract ${contractId} already belongs to another branch/role`);
  }
  if (existing) return;
  await BranchContract.create({ id: contractId, branchId, role }).save();
  if (!fixed) await createDynamicDatasource("BranchContract", { address: contractId });
}

function risk(key: string): bigint {
  return asBigInt(ADDRESSES.riskParameters[key], 0n);
}

/** Branch index is encoded in entity IDs, matching Ebisu's `collIndex:key`. */
export function branchIndexOf(branch: Branch): number {
  return branch.index ?? PRIMARY_BRANCH_INDEX;
}

export function troveEntityId(branchIndex: number, troveId: number): string {
  return `${branchIndex}:${troveId}`;
}

/**
 * The per-branch contracts a branch registration must supply. The event path
 * (mappings/registry.ts) and the storage-read fallback (chain/registry.ts) both
 * walk this list, and branch discovery diverges silently if they disagree.
 */
export const BRANCH_ROLES = [
  "trove_manager",
  "trove_nft",
  "stability_pool",
  "borrower_operations",
  "active_pool",
  "branch_manager",
] as const;

/**
 * Registration, parameter updates and fee minting all look batches up by this
 * id, and Trove.interestBatchId is the foreign key pointing at it — so the
 * entity id and the reference to it are built here, in one place.
 */
export function interestBatchId(branchIndex: number, manager: string): string {
  return `${branchIndex}:${manager}`;
}

export async function ensureToken(address: string, isStarUsd: boolean): Promise<Token> {
  const existing = await Token.get(address);
  if (existing) return existing;
  const token = Token.create({
    id: address,
    code: isStarUsd ? ADDRESSES.assets.starUsdCode : address === PRIMARY_BRANCH_ID ? "XLM" : "UNKNOWN",
    decimals: 7,
    isStarUsd,
  });
  await token.save();
  return token;
}

/**
 * Load the branch, creating it from the deployment manifest on first sight.
 * Risk parameters are seeded from the manifest and then kept current by
 * `risk/executed` events.
 */
export async function ensureBranch(branchId: string = PRIMARY_BRANCH_ID,
  registration?: { index: number; contracts: Partial<typeof ADDRESSES.contracts> }): Promise<Branch> {
  const existing = await Branch.get(branchId);
  if (existing) {
    if (registration && existing.index !== registration.index) throw new Error("Branch index changed");
    return existing;
  }

  if (branchId !== PRIMARY_BRANCH_ID && !registration) throw new Error(`Branch ${branchId} has not been registered`);

  await ensureToken(branchId, false);
  const c = registration ? { ...ADDRESSES.contracts, ...registration.contracts } : ADDRESSES.contracts;
  const parameter = branchId === PRIMARY_BRANCH_ID ? risk : () => 0n;
  const branch = Branch.create({
    id: branchId,
    historyComplete: HISTORY_MODE === "fullReplay" && branchId === PRIMARY_BRANCH_ID,
    index: registration?.index ?? PRIMARY_BRANCH_INDEX,
    tokenId: branchId,
    troveManager: c.trove_manager,
    troveNft: c.trove_nft,
    stabilityPoolAddress: c.stability_pool,
    borrowerOperations: c.borrower_operations,
    activePoolAddress: c.active_pool,
    branchManager: c.branch_manager,
    sortedTroves: branchId === PRIMARY_BRANCH_ID ? c.sorted_troves : registration?.contracts.sorted_troves,

    minimumCollateralRatio: parameter("minimum_collateral_ratio"),
    criticalCollateralRatio: parameter("critical_collateral_ratio"),
    shutdownCollateralRatio: parameter("shutdown_collateral_ratio"),
    batchCollateralRatioBuffer: parameter("batch_collateral_ratio_buffer"),
    minimumDebt: parameter("minimum_debt"),
    debtCap: parameter("debt_cap"),
    minimumAnnualInterestRate: parameter("minimum_annual_interest_rate"),
    maximumAnnualInterestRate: parameter("maximum_annual_interest_rate"),
    maximumAnnualBatchFee: parameter("maximum_annual_batch_fee"),
    stabilityPoolYieldSplit: parameter("stability_pool_yield_split"),
    liquidationPenaltySp: parameter("liquidation_penalty_sp"),
    liquidationPenaltyRedist: parameter("liquidation_penalty_redist"),
    minimumStabilityPoolBalance: parameter("minimum_stability_pool_balance"),
    urgentRedemptionBonus: parameter("urgent_redemption_bonus"),
    redemptionFeeFloor: parameter("redemption_fee_floor"),

    activeCollateral: 0n,
    activeDebt: 0n,
    defaultCollateral: 0n,
    defaultDebt: 0n,
    recordedDebt: 0n,
    weightedDebtSum: 0n,
    totalCollateral: 0n,
    totalDebt: 0n,
    activeTroveCount: 0,

    mintingPaused: false,
    bootstrapped: false,
    baseRate: 0n,

    interestMinted: 0n,
    stabilityPoolYieldMinted: 0n,
    routerMinted: 0n,

    updatedAtLedger: 0,
    updatedAt: new Date(0),
  });
  await branch.save();
  return branch;
}

/** Totals are the sum of active and default (redistribution) pool balances. */
export async function saveBranch(branch: Branch, decoded: DecodedEvent): Promise<void> {
  branch.totalCollateral = branch.activeCollateral + branch.defaultCollateral;
  branch.totalDebt = branch.activeDebt + branch.defaultDebt;
  branch.updatedAtLedger = decoded.ledger;
  branch.updatedAt = decoded.timestamp;
  await branch.save();
}

export async function ensureStabilityPool(branch: Branch): Promise<StabilityPool> {
  const id = String(branchIndexOf(branch));
  const existing = await StabilityPool.get(id);
  if (existing) return existing;
  const pool = StabilityPool.create({
    id,
    branchId: branch.id,
    totalDeposits: branch.historyComplete ? 0n : undefined,
    historyComplete: branch.historyComplete,
    collateralBalance: 0n,
    product: RATE_SCALE,
    currentScale: 0n,
    yieldMinted: 0n,
    depositorCount: 0,
    updatedAtLedger: 0,
  });
  await pool.save();
  return pool;
}

export async function ensureBorrowerInfo(
  address: string,
  ledger: number,
): Promise<BorrowerInfo> {
  const existing = await BorrowerInfo.get(address);
  if (existing) return existing;
  const info = BorrowerInfo.create({
    id: address,
    troveCount: 0,
    activeTroveCount: 0,
    firstSeenLedger: ledger,
    updatedAtLedger: ledger,
  });
  await info.save();
  return info;
}

/** A trove counts as open while it holds a position in the system. */
export function isOpenStatus(status: TroveStatus): boolean {
  return status === TroveStatus.Active || status === TroveStatus.Zombie;
}

/** Only Active troves occupy a SortedTroves position; zombies are unlinked. */
export function occupiesSortedList(status: TroveStatus): boolean {
  return status === TroveStatus.Active;
}

/**
 * Interest-rate brackets aggregate debt per floored rate, and — as in Ebisu —
 * only count troves that are not managed by a batch.
 */
export async function adjustRateBracket(
  branch: Branch,
  rate: bigint,
  debtDelta: bigint,
  troveDelta: number,
): Promise<void> {
  if (debtDelta === 0n && troveDelta === 0) return;
  const floored = flooredRate(rate);
  const id = `${branchIndexOf(branch)}:${floored}`;
  let bracket = await InterestRateBracket.get(id);
  if (!bracket) {
    bracket = InterestRateBracket.create({
      id,
      branchId: branch.id,
      rate: floored,
      totalDebt: 0n,
      troveCount: 0,
    });
  }
  const nextDebt = bracket.totalDebt + debtDelta;
  bracket.totalDebt = nextDebt > 0n ? nextDebt : 0n;
  bracket.troveCount = Math.max(0, bracket.troveCount + troveDelta);
  await bracket.save();
}

export async function recordTroveEvent(
  decoded: DecodedEvent,
  trove: Trove,
  branch: Branch,
  kind: TroveEventKind,
  extra: { owner?: string | null; batchManager?: string | null } = {},
): Promise<void> {
  const event = TroveEvent.create({
    id: decoded.eventId || `${decoded.txHash}:${decoded.ledger}`,
    troveId: trove.id,
    branchId: branch.id,
    kind,
    collateral: trove.collateral,
    debt: trove.debt,
    annualInterestRate: trove.annualInterestRate,
    status: trove.status,
    owner: extra.owner ?? trove.owner ?? undefined,
    batchManager: extra.batchManager ?? trove.batchManager ?? undefined,
    ledger: decoded.ledger,
    timestamp: decoded.timestamp,
    txHash: decoded.txHash,
  });
  await event.save();
}

export function statusFromTag(tag: string): TroveStatus {
  switch (tag) {
    case "Active":
      return TroveStatus.Active;
    case "Zombie":
      return TroveStatus.Zombie;
    case "ClosedByOwner":
      return TroveStatus.ClosedByOwner;
    case "ClosedByLiquidation":
      return TroveStatus.ClosedByLiquidation;
    default:
      return TroveStatus.NonExistent;
  }
}
