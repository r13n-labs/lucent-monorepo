use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    InvalidCollateral = 2,
    InvalidTroveManager = 3,
    InvalidBorrowerOperations = 4,
    InvalidRoleConfiguration = 5,
    NotTroveManager = 6,
    NotBorrowerOperations = 7,
    InvalidAccount = 8,
    InvalidAmount = 9,
    NoCollateralToClaim = 10,
    ArithmeticOverflow = 11,
    ArithmeticUnderflow = 12,
    InsufficientCollateral = 13,
    ClaimEntryNotFound = 14,
    InvalidAdmin = 15,
    RolesAlreadyBound = 16,
    RolesNotBound = 17,
    NotAdmin = 18,
    NoPendingUpgrade = 19,
    InvalidUpgradeWasmHash = 20,
    UpgradeTimelockNotElapsed = 21,
    UpgradeArithmeticOverflow = 22,
    InvalidBranchManager = 23,
    NotSurplusOperator = 24,
    InvalidAdminRegistry = 25,
}

impl From<protocol_shared::upgradeable::UpgradeError> for Error {
    fn from(error: protocol_shared::upgradeable::UpgradeError) -> Self {
        use protocol_shared::upgradeable::UpgradeError;
        match error {
            UpgradeError::NoPendingUpgrade => Self::NoPendingUpgrade,
            UpgradeError::InvalidUpgradeWasmHash => Self::InvalidUpgradeWasmHash,
            UpgradeError::UpgradeTimelockNotElapsed => Self::UpgradeTimelockNotElapsed,
            UpgradeError::ArithmeticOverflow => Self::UpgradeArithmeticOverflow,
        }
    }
}
