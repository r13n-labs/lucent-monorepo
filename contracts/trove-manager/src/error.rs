use protocol_shared::upgradeable::UpgradeError;
use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    InvalidAdmin = 2,
    InvalidCollateral = 3,
    NotAdmin = 4,
    RolesAlreadyBound = 5,
    RolesNotBound = 6,
    InvalidRole = 7,
    InvalidRoleConfiguration = 8,
    UnauthorizedOperator = 9,
    InvalidAmount = 10,
    ArithmeticOverflow = 11,
    TroveNotFound = 12,
    TroveNotActive = 13,
    InvalidTroveState = 14,
    StaleTrove = 15,
    InvalidOrderingHint = 16,
    TroveAlreadyOrdered = 17,
    TroveNotOrdered = 18,
    InvalidInterestRate = 19,
    BatchNotFound = 20,
    BatchAlreadyExists = 21,
    BatchTroveLimit = 22,
    InvalidBatchState = 23,
    CannotRedistribute = 27,
    InvalidRedemption = 29,
    NoPendingUpgrade = 31,
    InvalidUpgradeWasmHash = 32,
    UpgradeTimelockNotElapsed = 33,
    UpgradeArithmeticOverflow = 34,
    BatchShareRatioTooHigh = 35,
    OnlyOneTroveLeft = 36,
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
