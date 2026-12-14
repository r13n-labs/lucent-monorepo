/**
 * Contract error matchers for negative-path e2e assertions.
 *
 * The CLI harness always embeds the word "failed" in thrown messages
 * (`stellar invoke X failed ...`), so matchers must **not** use bare
 * `/failed/i` — that would make every negative test pass on RPC/auth noise.
 *
 * Prefer the human error name and the explicit `Contract, #N` form from
 * diagnostics (see borrower-operations / branch-manager `Error` enums).
 */

/** BorrowerOperations::NotTroveOwner = 11 */
export const ERR_NOT_TROVE_OWNER = /NotTroveOwner|Contract, #11/;

/**
 * Non-owner economic adjust/close paths may surface either NotTroveOwner (#11)
 * or UnauthorizedInterestManager (#22) depending on the entrypoint branch
 * (owner check vs interest-manager authorization). Both prove the caller was
 * rejected; do not broaden to bare "failed".
 */
export const ERR_NOT_AUTHORIZED_FOR_TROVE =
  /NotTroveOwner|Contract, #11|UnauthorizedInterestManager|Contract, #22/;

/** BorrowerOperations::MintingDebtPaused = 13 */
export const ERR_MINTING_DEBT_PAUSED = /MintingDebtPaused|Contract, #13/;

/**
 * BorrowerOperations::ProtocolShutdown = 14, and
 * BranchManager::AlreadyShutdown = 14 (different crates, same code).
 */
export const ERR_PROTOCOL_SHUTDOWN = /ProtocolShutdown|Contract, #14/;
export const ERR_ALREADY_SHUTDOWN = /AlreadyShutdown|Contract, #14/;

/** BorrowerOperations::UnauthorizedInterestManager = 22 */
export const ERR_UNAUTHORIZED_INTEREST_MANAGER =
  /UnauthorizedInterestManager|Contract, #22/;

/**
 * BorrowerOperations::RateChangeTooSoon = 24
 *
 * Hard reject for interest-delegate `minimum_change_period` and some batch
 * manager rate paths. Owner rate changes inside `rate_change_cooldown` are
 * allowed and instead pay an anti-gaming upfront fee on entire debt — see
 * borrower-lifecycle (owner fee path) vs interest-delegate (this error).
 */
export const ERR_RATE_CHANGE_TOO_SOON = /RateChangeTooSoon|Contract, #24/;

/** BorrowerOperations::UpfrontFeeTooHigh = 16 */
export const ERR_UPFRONT_FEE_TOO_HIGH = /UpfrontFeeTooHigh|Contract, #16/;

/** BorrowerOperations::BelowMinimumDebt = 17 */
export const ERR_BELOW_MINIMUM_DEBT = /BelowMinimumDebt|Contract, #17/;

/** BorrowerOperations::DelegateRangeInvalid = 23 */
export const ERR_DELEGATE_RANGE_INVALID = /DelegateRangeInvalid|Contract, #23/;

/** BorrowerOperations::TroveNotActive = 12 */
export const ERR_TROVE_NOT_ACTIVE = /TroveNotActive|Contract, #12/;

/** BorrowerOperations::BatchManagerAlreadyRegistered = 25 */
export const ERR_BATCH_MANAGER_ALREADY_REGISTERED =
  /BatchManagerAlreadyRegistered|Contract, #25/;

/** CollateralRegistry::InvalidRedemptionAmount = 31 */
export const ERR_INVALID_REDEMPTION_AMOUNT =
  /InvalidRedemptionAmount|Contract, #31/;

/** CollateralRegistry::InvalidMaximumFee = 32 */
export const ERR_INVALID_MAXIMUM_FEE = /InvalidMaximumFee|Contract, #32/;

/** StabilityPool::NoCollateralGain = 12 */
export const ERR_NO_COLLATERAL_GAIN = /NoCollateralGain|Contract, #12/;

/** StabilityPool::InvalidAmount = 10 */
export const ERR_SP_INVALID_AMOUNT = /InvalidAmount|Contract, #10/;

/** BranchManager::ShutdownThresholdNotReached = 13 */
export const ERR_SHUTDOWN_THRESHOLD =
  /ShutdownThresholdNotReached|Contract, #13/;

/** BranchManager::UnauthorizedPriceFeed = 27 */
export const ERR_UNAUTHORIZED_PRICE_FEED = /UnauthorizedPriceFeed|Contract, #27/;

/** BorrowerOperations::BelowMinimumCollateralRatio = 18 */
export const ERR_BELOW_MINIMUM_COLLATERAL_RATIO =
  /BelowMinimumCollateralRatio|Contract, #18/;

/** BorrowerOperations::BelowCriticalCollateralRatio = 19 */
export const ERR_BELOW_CRITICAL_COLLATERAL_RATIO =
  /BelowCriticalCollateralRatio|Contract, #19/;

/** Recovery-mode withdrawal/borrow failures. */
export const ERR_RECOVERY_ADJUSTMENT =
  /BelowCriticalCollateralRatio|Contract, #19|BelowMinimumCollateralRatio|Contract, #18/;

/** BranchManager::NothingToLiquidate = 23 */
export const ERR_NOTHING_TO_LIQUIDATE = /NothingToLiquidate|Contract, #23/;

/** BranchManager::CannotRedistribute = 24 */
export const ERR_CANNOT_REDISTRIBUTE = /CannotRedistribute|Contract, #24/;

/** BranchManager::NotShutdown = 26 */
export const ERR_NOT_SHUTDOWN = /NotShutdown|Contract, #26/;

/** BorrowerOperations::BatchShareRatioNotExceeded = 33 */
export const ERR_BATCH_SHARE_RATIO_NOT_EXCEEDED =
  /BatchShareRatioNotExceeded|Contract, #33/;

/** BorrowerOperations::InvalidBatchManager = 28 */
export const ERR_INVALID_BATCH_MANAGER = /InvalidBatchManager|Contract, #28/;

/** xlm-usd-test-oracle::StalePrice */
export const ERR_STALE_PRICE = /StalePrice|Contract, #/;
