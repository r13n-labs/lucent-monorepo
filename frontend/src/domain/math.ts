import { FEE_BUFFER, ONE_YEAR_SECONDS, RATE_SCALE, STELLAR_BASE_RESERVE, TOKEN_UNIT } from "./precision.ts";

export class MathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MathError";
  }
}

function requireNonNegative(value: bigint, label: string): bigint {
  if (value < 0n) {
    throw new MathError(`${label} must be non-negative`);
  }
  return value;
}

export function mulDivFloor(multiplicand: bigint, multiplier: bigint, denominator: bigint): bigint {
  requireNonNegative(multiplicand, "multiplicand");
  requireNonNegative(multiplier, "multiplier");
  if (denominator <= 0n) {
    throw new MathError("division by zero");
  }
  return (multiplicand * multiplier) / denominator;
}

export function mulDivCeil(multiplicand: bigint, multiplier: bigint, denominator: bigint): bigint {
  requireNonNegative(multiplicand, "multiplicand");
  requireNonNegative(multiplier, "multiplier");
  if (denominator <= 0n) {
    throw new MathError("division by zero");
  }
  const numerator = multiplicand * multiplier;
  return (numerator + denominator - 1n) / denominator;
}

/** Collateral ratio in RATE_SCALE units: collateral * price / debt. */
export function collateralRatio(collateral: bigint, debt: bigint, price: bigint): bigint {
  requireNonNegative(collateral, "collateral");
  requireNonNegative(debt, "debt");
  if (price <= 0n) {
    throw new MathError("price must be positive");
  }
  if (debt === 0n) {
    return (1n << 255n) - 1n;
  }
  return mulDivFloor(collateral, price, debt);
}

/**
 * Max collateral that can be withdrawn while keeping CR >= MCR at the current price.
 * If debt is zero, the full collateral is withdrawable.
 */
export function maxWithdrawableCollateral(
  collateral: bigint,
  debt: bigint,
  price: bigint,
  mcr: bigint,
): bigint {
  requireNonNegative(collateral, "collateral");
  requireNonNegative(debt, "debt");
  requireNonNegative(mcr, "mcr");
  if (price <= 0n) {
    throw new MathError("price must be positive");
  }
  if (debt === 0n) {
    return collateral;
  }
  // min collateral for CR >= MCR: ceil(mcr * debt / price)
  const minCollateral = mulDivCeil(mcr, debt, price);
  return collateral > minCollateral ? collateral - minCollateral : 0n;
}

/**
 * Max additional debt that can be borrowed while keeping CR >= MCR at the current price.
 */
export function maxBorrowableIncrease(
  collateral: bigint,
  debt: bigint,
  price: bigint,
  mcr: bigint,
): bigint {
  requireNonNegative(collateral, "collateral");
  requireNonNegative(debt, "debt");
  requireNonNegative(mcr, "mcr");
  if (price <= 0n) {
    throw new MathError("price must be positive");
  }
  if (mcr === 0n) {
    throw new MathError("mcr must be positive");
  }
  // max total debt for CR >= MCR: floor(collateral * price / mcr)
  const maxDebt = mulDivFloor(collateral, price, mcr);
  return maxDebt > debt ? maxDebt - debt : 0n;
}

/** Price at which CR equals MCR, in PRICE_SCALE units. */
export function liquidationPrice(collateral: bigint, debt: bigint, mcr: bigint): bigint {
  requireNonNegative(collateral, "collateral");
  requireNonNegative(debt, "debt");
  requireNonNegative(mcr, "mcr");
  if (collateral === 0n) {
    return 0n;
  }
  return mulDivCeil(debt, mcr, collateral);
}

/** Total debt / debt cap, in RATE_SCALE units. */
export function debtCapUsage(totalDebt: bigint, debtCap: bigint): bigint {
  requireNonNegative(totalDebt, "totalDebt");
  requireNonNegative(debtCap, "debtCap");
  if (debtCap === 0n) {
    throw new MathError("debt cap is zero");
  }
  return mulDivFloor(totalDebt, RATE_SCALE, debtCap);
}

/** Rough annual interest cost at the current debt and rate, in token base units. */
export function annualInterestCost(debt: bigint, annualRate: bigint): bigint {
  requireNonNegative(debt, "debt");
  requireNonNegative(annualRate, "annualRate");
  return mulDivFloor(debt, annualRate, RATE_SCALE);
}

export function upfrontFeeEstimate(debtIncrease: bigint, annualRate: bigint, periodSeconds: bigint): bigint {
  requireNonNegative(debtIncrease, "debtIncrease");
  requireNonNegative(annualRate, "annualRate");
  requireNonNegative(periodSeconds, "periodSeconds");
  const denominator = ONE_YEAR_SECONDS * RATE_SCALE;
  return mulDivCeil(debtIncrease * annualRate, periodSeconds, denominator);
}

/** USD display value of XLM collateral in PRICE_SCALE units. */
export function usdValue(tokenAmount: bigint, price: bigint): bigint {
  requireNonNegative(tokenAmount, "tokenAmount");
  if (price <= 0n) {
    throw new MathError("price must be positive");
  }
  return mulDivFloor(tokenAmount, price, TOKEN_UNIT);
}

export function spendableXlm(balance: bigint, subentryCount: number): bigint {
  requireNonNegative(balance, "balance");
  if (subentryCount < 0) {
    throw new MathError("subentryCount must be non-negative");
  }
  const minimum = (2n + BigInt(subentryCount)) * STELLAR_BASE_RESERVE;
  const reserved = minimum + FEE_BUFFER;
  return balance > reserved ? balance - reserved : 0n;
}

export type RiskBand = "Safer" | "Moderate" | "Near liquidation";

export function riskBand(ratio: bigint, mcr: bigint, ccr: bigint): RiskBand {
  requireNonNegative(ratio, "ratio");
  requireNonNegative(mcr, "mcr");
  requireNonNegative(ccr, "ccr");
  if (ratio < mulDivCeil(mcr, 11n, 10n)) {
    return "Near liquidation";
  }
  if (ratio < ccr) {
    return "Moderate";
  }
  return "Safer";
}
