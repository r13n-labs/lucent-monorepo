use protocol_shared::upgradeable::UpgradeError;
use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    InvalidAdmin = 2,
    InvalidCollateralSac = 3,
    NotAdmin = 4,
    RolesAlreadyBound = 5,
    RolesNotBound = 6,
    InvalidActivePool = 7,
    InvalidTroveManager = 8,
    InvalidRoleConfiguration = 9,
    ActivePoolRelationshipMismatch = 10,
    NotActivePool = 11,
    NotTroveManager = 12,
    InvalidAmount = 13,
    ArithmeticOverflow = 14,
    InsufficientAccountedCollateral = 15,
    InsufficientDebt = 16,
    BalanceInvariantViolation = 17,
    TokenBalanceMismatch = 18,
    NoPendingUpgrade = 19,
    InvalidUpgradeWasmHash = 20,
    UpgradeTimelockNotElapsed = 21,
    UpgradeArithmeticOverflow = 22,
    InvalidAdminRegistry = 23,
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
