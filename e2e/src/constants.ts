/** starUSD and native XLM use 7 decimal places. */
export const UNIT = 10_000_000n;

/** Interest / ratio fixed-point scale (1e14). */
export const RATE_SCALE = 100_000_000_000_000n;

/** 5% annual interest rate. */
export const RATE_5_PERCENT = RATE_SCALE / 20n;

/** 6% annual interest rate. */
export const RATE_6_PERCENT = (RATE_SCALE * 6n) / 100n;

/** 7% annual interest rate. */
export const RATE_7_PERCENT = (RATE_SCALE * 7n) / 100n;

/** Mock oracle $0.20 / XLM (14 decimal PRICE_SCALE units). */
export const ORACLE_PRICE_020 = 20_000_000_000_000n;

/**
 * Liquidation mock price $0.15 / XLM — matches scripts/testnet/journey-suite.sh.
 * Puts the offset target (~730 XLM / 100 starUSD) below MCR while keeping
 * the well-collateralized provider safe.
 */
export const ORACLE_PRICE_015 = 15_000_000_000_000n;

/** Bootstrap trove (admin anchor). Must remain open while the branch is live. */
export const BOOTSTRAP_COLLATERAL = 5_000n * UNIT;
export const BOOTSTRAP_BORROWED = 100n * UNIT;
export const BOOTSTRAP_RATE = RATE_5_PERCENT;
export const BOOTSTRAP_MAX_FEE = 5n * UNIT;

/** Typical user trove sizes (matches smoke spirit). */
export const USER_COLLATERAL = 1_500n * UNIT;
export const USER_BORROWED = 100n * UNIT;
export const USER_MAX_FEE = 5n * UNIT;

/** Collateral withdraw used in adjust journey. */
export const USER_COLLATERAL_WITHDRAW = 100n * UNIT;

/** Debt adjust amounts. */
export const USER_DEBT_INCREASE = 10n * UNIT;
export const USER_DEBT_REPAY = 5n * UNIT;

/** Stability Pool deposit sizes (LUC-02 style). */
export const SP_HONEST_DEPOSIT = 100n * UNIT;
export const SP_LATE_DEPOSIT = 900n * UNIT;

/** Headroom for close after interest. */
export const CLOSE_DEBT_HEADROOM = 50n * UNIT;

// --- Journey amounts aligned with scripts/testnet/journey-suite.sh ----------

/** Safe SP provider trove (stays above MCR at liquidation price). */
export const PROVIDER_COLLATERAL = 3_000n * UNIT;
export const PROVIDER_BORROWED = 300n * UNIT;
export const PROVIDER_RATE = (RATE_SCALE * 8n) / 100n;

/** Under-collateralized offset target once price drops to $0.15. */
export const OFFSET_TARGET_COLLATERAL = 730n * UNIT;
export const OFFSET_TARGET_BORROWED = 100n * UNIT;
export const OFFSET_TARGET_RATE = (RATE_SCALE * 10n) / 100n;

/** SP deposit used to absorb offset liquidations. */
export const OFFSET_SP_DEPOSIT = 150n * UNIT;

/** Lowest-rate redemption target (matches journey-suite). */
export const REDEMPTION_COLLATERAL = 1_000n * UNIT;
export const REDEMPTION_BORROWED = 100n * UNIT;
export const REDEMPTION_RATE = RATE_SCALE / 100n; // 1% = min rate
export const REDEMPTION_AMOUNT = 20n * UNIT;

/**
 * Extreme mock price used only by the gated shutdown journey so system TCR
 * falls below SCR (100%) regardless of residual coll/debt from prior suites.
 * PRICE_SCALE = 1e14 → this is $0.00001 / XLM.
 *
 * Rate bounds and rate-change periods come from `deployment.risk_parameters`
 * at runtime (see `riskParamBigint`) — do not re-hardcode profile values here.
 */
export const ORACLE_PRICE_SHUTDOWN = 1_000_000_000n;
