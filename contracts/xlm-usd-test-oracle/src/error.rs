use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidAdmin = 1,
    InvalidXlmSac = 2,
    InvalidPrice = 3,
    InvalidMaxAge = 4,
    NotAdmin = 5,
    NotInitialized = 6,
    StalePrice = 7,
    ArithmeticOverflow = 8,
    InvalidBranchManager = 9,
}
