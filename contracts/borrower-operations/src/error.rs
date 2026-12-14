use protocol_shared::upgradeable::UpgradeError;
use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    InvalidAdmin = 2,
    InvalidAsset = 3,
    NotAdmin = 4,
    ComponentsAlreadyBound = 5,
    ComponentsNotBound = 6,
    InvalidComponent = 7,
    ComponentRelationshipMismatch = 8,
    InvalidAmount = 9,
    InvalidAdjustment = 10,
    NotTroveOwner = 11,
    TroveNotActive = 12,
    MintingDebtPaused = 13,
    ProtocolShutdown = 14,
    InvalidInterestRate = 15,
    UpfrontFeeTooHigh = 16,
    BelowMinimumDebt = 17,
    BelowMinimumCollateralRatio = 18,
    BelowCriticalCollateralRatio = 19,
    DebtCapExceeded = 20,
    ArithmeticOverflow = 21,
    UnauthorizedInterestManager = 22,
    DelegateRangeInvalid = 23,
    RateChangeTooSoon = 24,
    BatchManagerAlreadyRegistered = 25,
    BatchManagerNotRegistered = 26,
    BatchFeeCanOnlyDecrease = 27,
    InvalidBatchManager = 28,
    NoPendingUpgrade = 29,
    InvalidUpgradeWasmHash = 30,
    UpgradeTimelockNotElapsed = 31,
    UpgradeArithmeticOverflow = 32,
    BatchShareRatioNotExceeded = 33,
    BootstrapAdminOnly = 34,
    MaximumDebtExceeded = 35,
    NewPriceFeedFailureDetected = 36,
    InvalidAdminRegistry = 37,
}

impl From<UpgradeError> for Error {
    fn from(error: UpgradeError) -> Self {
        match error {
            UpgradeError::NoPendingUpgrade => Self::NoPendingUpgrade,
            UpgradeError::InvalidUpgradeWasmHash => Self::InvalidUpgradeWasmHash,
            UpgradeError::UpgradeTimelockNotElapsed => Self::UpgradeTimelockNotElapsed,
            UpgradeError::ArithmeticOverflow => Self::UpgradeArithmeticOverflow,
        }
    }
}
