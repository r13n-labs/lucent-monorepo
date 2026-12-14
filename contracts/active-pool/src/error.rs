use protocol_shared::upgradeable::UpgradeError;
use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    // Reserved for compatibility with the removed-in-advance initializer
    // pattern. Constructors cannot execute twice.
    AlreadyInitialized = 1,
    NotInitialized = 2,
    InvalidAdmin = 3,
    InvalidCollateralSac = 4,
    NotAdmin = 5,
    RolesAlreadyBound = 6,
    RolesNotBound = 7,
    InvalidRole = 8,
    InvalidRoleConfiguration = 9,
    UnauthorizedOperator = 10,
    InvalidAmount = 11,
    InvalidTransferParty = 12,
    ArithmeticOverflow = 13,
    InsufficientAccountedCollateral = 14,
    InsufficientActualCollateral = 15,
    InsufficientDebt = 16,
    BalanceInvariantViolation = 17,
    TokenBalanceMismatch = 18,
    NoPendingUpgrade = 19,
    InvalidUpgradeWasmHash = 20,
    UpgradeTimelockNotElapsed = 21,
    UpgradeArithmeticOverflow = 22,
    InvalidTroveChange = 23,
    InvalidAggregateState = 24,
    InvalidRiskParameters = 25,
    MissingBatchManager = 26,
    ShutdownAlreadySet = 27,
    ProtocolShutdown = 28,
    InvalidAdminRegistry = 29,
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
