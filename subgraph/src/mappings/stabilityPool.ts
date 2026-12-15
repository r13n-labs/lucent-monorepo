import type { SorobanEvent } from "@subql/types-stellar";

import { StabilityPoolDeposit, StabilityPoolOffset } from "../types";
import { asAddress, asBigInt, decodeEvent } from "../decode/scval";
import {
  branchIdFor,
  branchIndexOf,
  ensureBranch,
  ensureStabilityPool,
} from "./common";

/** Same floor operations and scale bound as stability-pool.depositor_state. */
export function compoundedDeposit(deposit: bigint, snapshotProduct: bigint, snapshotScale: bigint,
  product: bigint, scale: bigint): bigint {
  if (deposit === 0n) return 0n;
  if (snapshotProduct <= 0n || product <= 0n || scale < snapshotScale) throw new Error("Invalid SP product/scale");
  const delta = scale - snapshotScale;
  if (delta > 8n) return 0n;
  return ((deposit * product) / snapshotProduct) / (10_000_000n ** delta);
}

/**
 * Stability pool.
 *
 * `DepositChanged.deposit` is the depositor's post-state balance, while
 * `collateral_paid` / `yield_paid` are per-event payouts, so the balance is
 * assigned and the payouts accumulate.
 *
 * The event carries no pool-wide total (contracts/stability-pool/src/lib.rs's
 * `DepositChanged` has no such field), so `pool.totalDeposits` is maintained
 * incrementally here as the delta in this one depositor's balance. That is
 * exact between two `DepositChanged` events for the same depositor: any
 * compounding from an intervening liquidation offset is applied to
 * `pool.totalDeposits` directly by `handleSpOffsetApplied`'s contract-reported
 * total, not derived from any depositor's stored balance.
 *
 * `collateral_paid` here is an immediate payout (contracts/stability-pool/src/
 * lib.rs's `provide`/`withdraw` call `pay()` with it when `claim: true`), so it
 * leaves pool custody now — unlike a claim of previously *stashed* collateral,
 * which `handleSpCollateralClaimed` already accounts for separately.
 */
export async function handleSpDepositChanged(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const depositor = asAddress(decoded.topics[2]);
  if (!depositor) return;

  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const pool = await ensureStabilityPool(branch);
  const id = `${branchIndexOf(branch)}:${depositor}`;

  const deposit = asBigInt(decoded.data.deposit);
  const collateralPaid = asBigInt(decoded.data.collateral_paid);
  let record = await StabilityPoolDeposit.get(id);
  // A first-seen depositor in partial history may already have deposited before
  // indexing began. Its post-balance is not an inflow and cannot update a total.
  const hasBaseline = !!record || pool.historyComplete;
  const previousDeposit = record ? compoundedDeposit(record.deposit, record.snapshotProduct,
    record.snapshotScale, pool.product, pool.currentScale) : 0n;
  if (!record) {
    record = StabilityPoolDeposit.create({
      id,
      poolId: pool.id,
      branchId: branch.id,
      depositor,
      deposit: 0n,
      snapshotProduct: pool.product,
      snapshotScale: pool.currentScale,
      collateralPaidCumulative: 0n,
      yieldPaidCumulative: 0n,
      collateralClaimedCumulative: 0n,
      firstSeenLedger: decoded.ledger,
      updatedAtLedger: decoded.ledger,
    });
  }

  const hadDeposit = record.deposit > 0n;
  record.deposit = deposit;
  record.snapshotProduct = pool.product;
  record.snapshotScale = pool.currentScale;
  record.collateralPaidCumulative += collateralPaid;
  record.yieldPaidCumulative += asBigInt(decoded.data.yield_paid);
  record.updatedAtLedger = decoded.ledger;
  await record.save();

  // Depositor count follows "currently holds a balance," in either direction,
  // not just first-ever-seen: a depositor who fully withdraws and later
  // returns must be counted again, not only counted once for life.
  const hasDeposit = deposit > 0n;
  if (hasDeposit && !hadDeposit) {
    pool.depositorCount += 1;
  } else if (!hasDeposit && hadDeposit) {
    pool.depositorCount = Math.max(0, pool.depositorCount - 1);
  }

  // A stored unknown total loads as null rather than undefined.
  if (!hasBaseline) pool.totalDeposits = undefined;
  else if (pool.totalDeposits != null) {
    pool.totalDeposits += deposit - previousDeposit;
    if (pool.totalDeposits < 0n) throw new Error("SP deposit accounting became negative; baseline/history incomplete");
  }
  pool.collateralBalance =
    pool.collateralBalance > collateralPaid ? pool.collateralBalance - collateralPaid : 0n;
  pool.updatedAtLedger = decoded.ledger;
  await pool.save();
}

/**
 * `stability_pool/offset` — a liquidation absorbed by the pool. Carries the
 * post-state product/scale used by the P·S compounded-deposit accounting.
 */
export async function handleSpOffsetApplied(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const pool = await ensureStabilityPool(branch);

  pool.totalDeposits = asBigInt(decoded.data.total_deposits, pool.totalDeposits);
  pool.product = asBigInt(decoded.data.product, pool.product);
  pool.currentScale = asBigInt(decoded.data.scale, pool.currentScale);
  pool.collateralBalance += asBigInt(decoded.data.collateral);
  pool.updatedAtLedger = decoded.ledger;
  await pool.save();

  const offset = StabilityPoolOffset.create({
    id: decoded.eventId || `${decoded.txHash}:${decoded.ledger}`,
    branchId: branch.id,
    debtOffset: asBigInt(decoded.data.debt),
    collateralGained: asBigInt(decoded.data.collateral),
    totalDeposits: asBigInt(decoded.data.total_deposits),
    product: asBigInt(decoded.data.product),
    scale: asBigInt(decoded.data.scale),
    ledger: decoded.ledger,
    timestamp: decoded.timestamp,
    txHash: decoded.txHash,
  });
  await offset.save();
}

export async function handleSpCollateralClaimed(event: SorobanEvent): Promise<void> {
  const decoded = decodeEvent(event);
  if (!decoded) return;
  const depositor = asAddress(decoded.topics[2]);
  if (!depositor) return;

  const branch = await ensureBranch(await branchIdFor(decoded.contractId));
  const pool = await ensureStabilityPool(branch);
  const amount = asBigInt(decoded.data.amount);
  const id = `${branchIndexOf(branch)}:${depositor}`;

  const record = await StabilityPoolDeposit.get(id);
  if (record) {
    record.collateralClaimedCumulative += amount;
    record.updatedAtLedger = decoded.ledger;
    await record.save();
  }

  pool.collateralBalance = pool.collateralBalance > amount ? pool.collateralBalance - amount : 0n;
  pool.updatedAtLedger = decoded.ledger;
  await pool.save();
}
