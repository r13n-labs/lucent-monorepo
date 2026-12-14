use protocol_shared::upgradeable::UpgradeError;
use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    // Reserved from the removed public initializer. Constructors cannot run
    // twice on-chain, so this code must not be reused by future upgrades.
    AlreadyInitialized = 1,
    NotInitialized = 2,
    NotLucentAdmin = 3,
    BranchFactoryNotSet = 4,
    NotBranchFactory = 5,
    MaxCollateralsReached = 6,
    TokenAlreadyRegistered = 7,
    TokenNotRegistered = 8,
    InvalidIndex = 9,
    // Codes 10 and 11 belonged to incomplete redemption-fee behavior. They
    // remain reserved so deployed clients never see those codes reused.
    NoPendingUpgrade = 12,
    InvalidUpgradeWasmHash = 13,
    UpgradeTimelockNotElapsed = 14,
    BranchFactoryAlreadySet = 15,
    InvalidBranchFactory = 16,
    InvalidCollateralToken = 17,
    InvalidBranchComponent = 18,
    InvalidBranchConfiguration = 19,
    BranchProposalAlreadyExists = 20,
    BranchProposalNotFound = 21,
    BranchActivationTimelockNotElapsed = 22,
    // Code 23 belonged to the removed registry-level branch disable feature.
    // It remains reserved so deployed clients never see it reused.
    ComponentAlreadyRegistered = 24,
    NoPendingLucentAdmin = 25,
    NotPendingLucentAdmin = 26,
    InvalidLucentAdmin = 27,
    InvalidStarUSD = 28,
    ArithmeticOverflow = 29,
    InvalidRegistryState = 30,
    InvalidRedemptionAmount = 31,
    InvalidMaximumFee = 32,
    NoRedeemableDebt = 33,
    InvalidStarUSDController = 34,
    RedemptionIterationsTooHigh = 35,
    DuplicateInitialCollateral = 36,
    InvalidPauseGuardian = 37,
    NotPauseGuardian = 38,
    InvalidBranchBatch = 39,
    NoBranchesRegistered = 40,
}

impl From<UpgradeError> for Error {
    fn from(error: UpgradeError) -> Self {
        match error {
            UpgradeError::NoPendingUpgrade => Self::NoPendingUpgrade,
            UpgradeError::InvalidUpgradeWasmHash => Self::InvalidUpgradeWasmHash,
            UpgradeError::UpgradeTimelockNotElapsed => Self::UpgradeTimelockNotElapsed,
            UpgradeError::ArithmeticOverflow => Self::ArithmeticOverflow,
        }
    }
}
