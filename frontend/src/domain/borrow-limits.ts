import { maxBorrowableIncrease, maxWithdrawableCollateral, mulDivCeil } from "./math.ts";
import { ONE_YEAR_SECONDS, RATE_SCALE } from "./precision.ts";

export type BorrowTerms = {
  recordedDebt: bigint;
  weightedDebt: bigint;
  weightedBatchFee: bigint;
  principal: bigint;
  feePeriod: bigint;
};

type Market = {
  borrowTerms: BorrowTerms | null;
  debtCap: bigint;
  totalDebt: bigint;
  vaultCollateral: bigint;
  price: bigint;
  mcr: bigint;
  ccr: bigint;
  batchBuffer: bigint;
};

type Position = {
  entireDebt: bigint;
  annualInterestRate: bigint;
  batchManager: string | null;
  redistributedDebt: bigint;
  // Accrued debt repriced on adjustment, for the entire batch when managed.
  accruedForRate: bigint;
  annualManagementFee: bigint;
};

const year = ONE_YEAR_SECONDS * RATE_SCALE;
const min = (a: bigint, b: bigint) => a < b ? a : b;

// ActivePool.approximate_average_rate after adding this principal. Leave pending
// interest out of the denominator and round up, so the estimate is conservative.
// All arithmetic stays in token base units. The signed fee cap is independent.
export function borrowFee(
  terms: BorrowTerms, amount: bigint, rate: bigint, position?: Position,
): bigint {
  if (amount <= 0n || rate < 0n) return 0n;
  const growth = amount + (position?.redistributedDebt ?? 0n);
  const weight = terms.weightedDebt + (growth + (position?.accruedForRate ?? 0n)) * rate;
  return mulDivCeil(amount * weight, terms.feePeriod, (terms.recordedDebt + growth) * year);
}

// Allow two minutes of additional interest between reading the snapshot and
// inclusion. A fresh simulation is still required when prices or balances move.
function headroom(market: Market, position?: Position) {
  const pool = market.borrowTerms;
  const branchInterest = pool ? mulDivCeil(pool.weightedDebt + pool.weightedBatchFee, 120n, year) : 0n;
  const debt = position?.entireDebt ?? 0n;
  const interest = position
    ? mulDivCeil(debt * (position.annualInterestRate + position.annualManagementFee), 120n, year)
    : 0n;
  return {
    debt: debt + interest,
    branchDebt: market.totalDebt + branchInterest,
    required: market.mcr + (position?.batchManager ? market.batchBuffer : 0n),
  };
}

export function maxBorrow(
  market: Market, collateral: bigint, rate: bigint, feeCap: bigint, position?: Position,
): bigint | null {
  const terms = market.borrowTerms;
  if (!terms || collateral < 0n || rate <= 0n || feeCap < 0n || market.price <= 0n) return null;
  const { debt, branchDebt, required } = headroom(market, position);
  const capacity = min(
    maxBorrowableIncrease(collateral, debt, market.price, required),
    maxBorrowableIncrease(market.vaultCollateral + (position ? 0n : collateral), branchDebt, market.price, market.ccr),
  );
  // The cap counts principal only. Both collateral ratios also include the fee.
  let low = 0n;
  let high = min(capacity, market.debtCap - terms.principal);
  while (low < high) {
    const amount = (low + high + 1n) / 2n;
    const fee = borrowFee(terms, amount, rate, position);
    if (fee <= feeCap && amount + fee <= capacity) low = amount;
    else high = amount - 1n;
  }
  return low;
}

export function maxWithdrawal(market: Market, collateral: bigint, position: Position): bigint {
  if (market.price <= 0n) return 0n;
  const { debt, branchDebt, required } = headroom(market, position);
  return min(
    maxWithdrawableCollateral(collateral, debt, market.price, required),
    maxWithdrawableCollateral(market.vaultCollateral, branchDebt, market.price, market.ccr),
  );
}
